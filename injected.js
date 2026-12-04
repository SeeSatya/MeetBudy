/**
 * injected.js — Runs in the PAGE's JavaScript context (not extension sandbox).
 *
 * KEY ARCHITECTURE ENHANCEMENTS (v1.5.3):
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. Robust Speaker DOM Scraper:
 *    Queries computed style borders, shadows, and outlines matching the active
 *    speaker highlight colors (light blue, classic blue, green) across all tiles
 *    to guarantee we identify speaking participants.
 * 2. WebRTC Stream ID Matching:
 *    Maps incoming audio track IDs to WebRTC stream IDs, matching them with
 *    corresponding video stream elements to resolve names and avatars.
 * 3. Glowing Green Speaker Boxes:
 *    Renders speaking participants inside a distinct, green-themed card
 *    (green border, dark green background) for high visibility.
 * 4. Webcam Probe Cleanup & Sender-Based Local Mic Hook (v1.5.2)
 * ─────────────────────────────────────────────────────────────────────────────
 */
(function () {
  'use strict';

  if (window.__meetRecorderInjected) {
    console.warn('[MeetRecorder] injected.js already active; skipping duplicate injection');
    return;
  }
  window.__meetRecorderInjected = true;

  const MSG_SOURCE_OUT = 'MEET_REC_PAGE';
  const MSG_SOURCE_CMD = 'MEET_REC_CMD';

  // ── Shared IndexedDB constants ─────────────────────────────────────────────
  const IDB_NAME    = 'MeetRecorderDB';
  const IDB_VERSION = 1;
  const IDB_STORE   = 'chunks';

  // ─── State ────────────────────────────────────────────────────────────────
  let audioCtx          = null;
  let audioDestNode     = null;
  let recordingGainNode = null; // Global gain node for recording mute

  const audioSources   = new Map(); // trackId → MediaStreamAudioSourceNode
  const audioLevels    = new Map(); // trackId → volume level (0 to 1)
  const trackGainNodes = new Map(); // trackId → GainNode for individual mix control
  const trackStreamMap = new Map(); // trackId → streamId (for WebRTC matching)
  const audioTracks    = new Map(); // trackId → MediaStreamTrack (v1.6.0)
  const trackSinkEls   = new Map(); // trackId → hidden <audio> sink (Chrome WebRTC priming)
  const trackAnalysers = new Map(); // trackId → { analyser, dataArray, track } (single-loop volume poll)
  let   volumePollId   = null;      // single setTimeout id driving ALL volume reads
  let   localMicData   = null;      // Uint8Array buffer for the local mic analyser

  const allVideoTracks          = [];
  const activeScreenShareTracks = [];
  let screenShareTrack          = null;
  let forceNoScreenShare        = false; // user override: treat canvas as no screenshare
  const probeDisposers          = new Map(); // trackId → idempotent probe disposal
  const observedTrackListeners  = new Map();
  const observedTrackOwners     = new Map(); // trackId → receiving peers
  const peerTrackIds            = new WeakMap();
  let trackSweepId = null;
  const videoProbes             = new Map(); // trackId → <video> element
  const domVideoElements        = new Map(); // trackId → Meet-owned <video> element
  let lastScreenShareDomScan    = 0;

  let activeRecordingSession = null; // Owns startup, outputs and finalization until fully drained.
  let mediaRecorder     = null;
  let isRecording       = false;
  let recordMimeType    = '';
  let currentRecordId   = null;
  let chunksSaved       = 0;
  let bytesSaved        = 0;

  // Background cozy image state
  let currentBgUrl = '';
  const bgImg = new Image();
  let bgLoaded = false;
  bgImg.onload = () => {
    bgLoaded = true;
    console.log('[MeetRecorder] Cozy background image loaded successfully');
  };
  bgImg.onerror = (err) => {
    console.error('[MeetRecorder] Failed to load cozy background image:', err);
  };

  // Canvas Compositor state
  let canvasElement = null;
  let canvasCtx = null;
  let recordingCanvasStream = null;
  let timerWorker = null;
  let canvasIntervalId = null;

  // Resolution Locking State
  let lockedWidth = 1920;
  let lockedHeight = 1080;

  // Audio mix controls
  let recordRemoteMics = true;
  let recordMyMic = false;
  let isRecordingMuted = false;
  let recordChosenOnly = false;
  let chosenSpeakers = [];
  let localMicGainNode = null;
  let customAudioTracks = [{ id: 1, name: 'EVERYONE', targets: ['EVERYONE'] }];
  let vipList = [];
  let vipsEnabled = false;
  const trackDestNodes = new Map();
  const trackGains     = new Map();
  // Secondary audio-only MediaRecorders, one per custom track beyond #1.
  // Map<trackId, { recorder, recordingId, name, mimeType, chunksSaved, bytesSaved }>
  const secondaryRecorders = new Map();
  const AUDIO_ONLY_MIME = 'audio/webm;codecs=opus';

  // Active Peer Connections
  const activePeerConnections = new Set();
  let currentLocalMicTrack = null;
  let localMicSourceNode = null;
  let localMicAnalyser = null;
  let localMicVolume = 0;
  const audioTrackToParticipant = new Map(); // trackId -> { name, avatarUrl }
  const localAudioBindings = new Set(); // Incoming tracks currently bound to self UI; never correlate these.
  let participantRoutingDirty = false;

  // IndexedDB database instance
  let idb = null;
  let idbPromise = null;

  // ─── IndexedDB Connection caching ──────────────────────────────────────────
  // Forget the cached connection so the next openIDB() reopens a fresh one.
  function resetIDB() {
    idb = null;
    idbPromise = null;
  }

  function openIDB() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve, reject) => {
      if (idb) return resolve(idb);
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains(IDB_STORE)) {
          const store = d.createObjectStore(IDB_STORE, { autoIncrement: true });
          store.createIndex('by_recording', 'recordingId', { unique: false });
        }
      };
      req.onsuccess = (e) => {
        idb = e.target.result;
        // When the extension is reloaded (or another connection upgrades the
        // DB), our handle enters a closing state and every later transaction
        // throws "database connection is closing". Drop the cached handle on
        // those events so the next write transparently reopens.
        idb.onversionchange = () => { try { idb.close(); } catch (_) {} resetIDB(); };
        idb.onclose         = () => { resetIDB(); };
        resolve(idb);
      };
      req.onerror = (e) => {
        console.error('[MeetRecorder] IDB open error:', e.target.error);
        idbPromise = null;
        reject(e.target.error);
      };
    });
    return idbPromise;
  }

  function isIDBConnClosing(err) {
    return !!err && (
      err.name === 'InvalidStateError' ||
      /connection is closing|database connection is closing/i.test(err.message || '')
    );
  }

  function writeChunkOnce(db, recordingId, chunkData) {
    return new Promise((resolve, reject) => {
      let tx;
      try {
        // transaction() throws synchronously when the connection is closing
        tx = db.transaction(IDB_STORE, 'readwrite');
      } catch (err) {
        reject(err);
        return;
      }
      const store = tx.objectStore(IDB_STORE);
      const req   = store.add({ recordingId, data: chunkData });
      req.onerror   = () => reject(req.error);
      tx.oncomplete = () => resolve();
      tx.onerror    = () => reject(tx.error);
      tx.onabort    = () => reject(tx.error || new Error('Chunk transaction aborted'));
    });
  }

  function writeChunkToDB(recordingId, chunkData, session) {
    const write = db => {
      // A timed-out open/reopen must not create a new transaction after the
      // saved session has been recovered and its committed chunks deleted.
      if (session.disposed) throw new Error('Recording session finalized before chunk write');
      return writeChunkOnce(db, recordingId, chunkData);
    };
    return openIDB().then(write)
      .catch(err => {
        if (!isIDBConnClosing(err)) throw err;
        // Stale connection — forget it and retry once with a fresh handle.
        console.warn('[MeetRecorder] IDB connection was closing, reopening…');
        resetIDB();
        return openIDB().then(write);
      });
  }

  // ─── Audio Context & Mixing ────────────────────────────────────────────────
  // Per-track node chain: [source gains] → [mixer] → [gate] → [destination]
  //   trackMixers : trackId → GainNode  (sources feed here; always gain=1)
  //   trackGains  : trackId → GainNode  (recording gate; 0 until rec starts; mute control)
  //   trackDestNodes: trackId → MediaStreamDestination
  const trackMixers = new Map(); // NEW: per-track source mixer

  function ensureAudioCtx() {
    if (!audioCtx || audioCtx.state === 'closed') {
      let context, destination, gate, mixer;
      try {
        context = new AudioContext();
        destination = context.createMediaStreamDestination();
        gate = context.createGain();
        gate.gain.setValueAtTime(0, context.currentTime);
        gate.connect(destination);
        mixer = context.createGain();
        mixer.gain.setValueAtTime(1, context.currentTime);
        mixer.connect(gate);
        // Publish only a complete root graph. A failed setup must be retryable.
        audioCtx = context;
        audioDestNode = destination;
        recordingGainNode = gate;
        trackMixers.set(1, mixer);
        trackDestNodes.set(1, destination);
        trackGains.set(1, gate);
      } catch (err) {
        [mixer, gate].forEach(node => { try { node?.disconnect(); } catch (_) {} });
        destination?.stream.getTracks().forEach(track => { try { track.stop(); } catch (_) {} });
        try { context?.close().catch(() => {}); } catch (_) {}
        audioCtx = null;
        audioDestNode = null;
        recordingGainNode = null;
        throw err;
      }
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return { audioCtx, audioDestNode };
  }

  function ensureTrackNodes(trackId) {
    if (!audioCtx) return null;
    if (trackMixers.has(trackId)) {
      return { destNode: trackDestNodes.get(trackId), gateNode: trackGains.get(trackId), mixerNode: trackMixers.get(trackId) };
    }
    let destNode, gateNode, mixerNode;
    try {
      destNode = audioCtx.createMediaStreamDestination();
      gateNode = audioCtx.createGain();
      mixerNode = audioCtx.createGain();
      gateNode.gain.setValueAtTime(0, audioCtx.currentTime);
      mixerNode.gain.setValueAtTime(1, audioCtx.currentTime);
      mixerNode.connect(gateNode);
      gateNode.connect(destNode);
      trackMixers.set(trackId, mixerNode);
      trackGains.set(trackId, gateNode);
      trackDestNodes.set(trackId, destNode);
      return { destNode, gateNode, mixerNode };
    } catch (err) {
      [mixerNode, gateNode].forEach(node => { try { node?.disconnect(); } catch (_) {} });
      destNode?.stream.getTracks().forEach(track => { try { track.stop(); } catch (_) {} });
      throw err;
    }
  }

  function reconcileCustomTrackNodes() {
    const liveIds = new Set(customAudioTracks.map(track => track.id));
    activeRecordingSession?.outputs.forEach(track => liveIds.add(track.id));
    liveIds.add(1);

    trackMixers.forEach((mixerNode, trackId) => {
      if (liveIds.has(trackId)) return;

      try { mixerNode.disconnect(); } catch (_) {}

      const gateNode = trackGains.get(trackId);
      if (gateNode) {
        try { gateNode.disconnect(); } catch (_) {}
      }

      const destNode = trackDestNodes.get(trackId);
      if (destNode?.stream) {
        try { destNode.stream.getTracks().forEach(t => t.stop()); } catch (_) {}
      }

      trackMixers.delete(trackId);
      trackGains.delete(trackId);
      trackDestNodes.delete(trackId);
      console.log(`[MeetRecorder] Pruned stale custom audio track nodes for track ${trackId}`);
    });
  }

  function rebuildAudioGraph() {
    if (!audioCtx) return;
    console.log('[MeetRecorder] Rebuilding WebAudio graph connections...');

    // 1. Disconnect all per-source gain nodes from any previous routing
    trackGainNodes.forEach(gNode => {
      try { gNode.disconnect(); } catch (_) {}
    });

    // 2. Disconnect local mic gain node
    if (localMicGainNode) {
      try { localMicGainNode.disconnect(); } catch (_) {}
    }

    // 3. For each custom track, route the appropriate sources into its MIXER node
    recordingAudioTracks().forEach(track => {
      const nodes = ensureTrackNodes(track.id);
      if (!nodes) return;

      // Use the mixer node as the target so sources bypass the gate
      const targetMixer = nodes.mixerNode || nodes.gateNode;
      const targets = track.targets || [];
      const includeEveryone = targets.includes('EVERYONE');
      const includeVipOnly  = targets.includes('VIP_ONLY');
      const includeMe       = targets.includes('ME');

      // A. Connect remote audio sources to this track's mixer
      if (recordRemoteMics) {
        audioSources.forEach((srcNode, trackId) => {
          const pInfo = getParticipantForTrack(trackId);
          const name  = pInfo ? pInfo.name : null;
          const isVip = name && vipList.includes(name);

          let connect = false;
          if (includeEveryone) {
            connect = true;
          } else if (includeVipOnly && vipsEnabled && isVip) {
            connect = true;
          } else if (name && targets.includes(name)) {
            connect = true;
          }

          if (connect) {
            const srcGain = trackGainNodes.get(trackId);
            if (srcGain) srcGain.connect(targetMixer);
          }
        });
      }

      // B. Connect local microphone to this track's mixer
      if (recordMyMic && !isRecordingMuted && localMicGainNode) {
        let connectLocalMic = false;
        const localInfo = getLocalUserInfo();
        const localName = localInfo ? localInfo.name : 'You';

        if (includeEveryone || includeMe || targets.includes(localName)) {
          connectLocalMic = true;
        }

        if (connectLocalMic) localMicGainNode.connect(targetMixer);
      }
    });

    console.log('[MeetRecorder] WebAudio graph connections rebuilt successfully.');
    participantRoutingDirty = false;
  }

  function updateTrackGains() {
    audioSources.forEach((srcNode, trackId) => {
      const gainNode = trackGainNodes.get(trackId);
      if (gainNode) {
        let targetGain = 0;
        if (recordRemoteMics) {
          if (recordChosenOnly) {
            const pInfo = getParticipantForTrack(trackId);
            if (pInfo && chosenSpeakers.includes(pInfo.name)) {
              targetGain = 1;
            }
          } else {
            targetGain = 1;
          }
        }
        gainNode.gain.setTargetAtTime(targetGain, audioCtx.currentTime, 0.05);
      }
    });
  }

  // ─── Local mic sender interception ──────────────────────────────────────────
  function getActiveLocalSentAudioTrack() {
    for (const pc of activePeerConnections) {
      try {
        const senders = pc.getSenders();
        for (const sender of senders) {
          const track = sender.track;
          if (track && track.kind === 'audio' && track.readyState === 'live' && track.enabled) {
            return track;
          }
        }
      } catch (_) {}
    }
    return null;
  }

  function addLocalMicTrack(track) {
    if (!track) return;
    try {
      const { audioCtx } = ensureAudioCtx();
      if (localMicSourceNode) {
        try { localMicSourceNode.disconnect(); } catch (_) {}
      }
      if (localMicAnalyser) {
        try { localMicAnalyser.disconnect(); } catch (_) {}
        localMicAnalyser = null;
      }
      localMicSourceNode = audioCtx.createMediaStreamSource(new MediaStream([track]));
      if (!localMicGainNode) {
        localMicGainNode = audioCtx.createGain();
        localMicGainNode.gain.setValueAtTime(1, audioCtx.currentTime);
      }
      localMicSourceNode.connect(localMicGainNode);
      rebuildAudioGraph();
      
      // Setup local mic volume monitoring — read by the shared volume poller.
      localMicAnalyser = audioCtx.createAnalyser();
      localMicAnalyser.fftSize = 64;
      localMicSourceNode.connect(localMicAnalyser);
      localMicData = new Uint8Array(localMicAnalyser.frequencyBinCount);
      ensureVolumePoll();

      console.log('[MeetRecorder] Local microphone connected to recording and volume monitoring active');
    } catch (err) {
      removeLocalMicTrack();
      currentLocalMicTrack = null;
      console.error('[MeetRecorder] Error adding local mic track:', err);
    }
  }

  function removeLocalMicTrack() {
    if (localMicSourceNode) {
      try { localMicSourceNode.disconnect(); } catch (_) {}
      localMicSourceNode = null;
    }
    if (localMicGainNode) {
      try { localMicGainNode.disconnect(); } catch (_) {}
      localMicGainNode = null;
    }
    if (localMicAnalyser) {
      try { localMicAnalyser.disconnect(); } catch (_) {}
    }
    localMicAnalyser = null;
    localMicData = null;
    localMicVolume = 0;
    console.log('[MeetRecorder] Local microphone disconnected from recording');
  }

  function updateLocalMicSource() {
    if (!isRecording) {
      removeLocalMicTrack();
      currentLocalMicTrack = null;
      return;
    }

    if (!recordMyMic || isRecordingMuted) {
      removeLocalMicTrack();
      currentLocalMicTrack = null;
      return;
    }

    const activeTrack = getActiveLocalSentAudioTrack();
    
    if (activeTrack) {
      if (currentLocalMicTrack !== activeTrack) {
        currentLocalMicTrack = activeTrack;
        addLocalMicTrack(activeTrack);
      }
    } else {
      if (currentLocalMicTrack) {
        removeLocalMicTrack();
        currentLocalMicTrack = null;
      }
    }
  }

  function setRecordMyMic(enabled) {
    recordMyMic = enabled;
    updateLocalMicSource();
  }

  // Mutes or unmutes the recording by zeroing all track GATE gains
  function setMuteAllMics(mute) {
    isRecordingMuted = mute;
    if (isRecording && audioCtx) {
      const targetGain = mute ? 0 : 1;
      // Gate gains live in trackGains map — set all to target
      trackGains.forEach(gateNode => {
        try { gateNode.gain.setTargetAtTime(targetGain, audioCtx.currentTime, 0.05); } catch (_) {}
      });
      console.log(`[MeetRecorder] All track recording gates set to: ${mute} (gain → ${targetGain})`);
    }
    updateLocalMicSource();
    rebuildAudioGraph();
  }

  // ─── Remote Audio Track Monitor & Graph Connection ───────────────────────────
  function connectAndMonitorAudioTrack(track) {
    if (audioSources.has(track.id)) return;
    try {
      const { audioCtx } = ensureAudioCtx();

      // Chrome WebRTC quirk: createMediaStreamSource on a remote audio track yields
      // silence unless the same MediaStream is also attached to an HTMLMediaElement.
      // We attach to a hidden, muted <audio> sink to prime the track. The sink is
      // muted so we don't double-play audio that Meet is already rendering.
      const primingStream = new MediaStream([track]);
      const sink = document.createElement('audio');
      trackSinkEls.set(track.id, sink);
      sink.srcObject = primingStream;
      sink.muted = true;
      sink.autoplay = true;
      sink.playsInline = true;
      sink.style.cssText = 'position:fixed;width:0;height:0;opacity:0;pointer-events:none;left:-9999px;top:-9999px;';
      (document.body || document.documentElement).appendChild(sink);
      sink.play().catch(() => {});

      const src = audioCtx.createMediaStreamSource(primingStream);
      audioSources.set(track.id, src);
      const gainNode = audioCtx.createGain();
      trackGainNodes.set(track.id, gainNode);
      src.connect(gainNode);

      // Tap the analyser off the SAME source node.
      monitorAudioTrack(track, src);

      // Initial gain is open, routing is handled dynamically in rebuildAudioGraph
      gainNode.gain.setValueAtTime(1, audioCtx.currentTime);
      rebuildAudioGraph();

      console.log(`[MeetRecorder] Track ${track.id} connected and routed`);
    } catch (err) {
      disconnectAudioTrack(track.id);
      console.error('[MeetRecorder] connectAndMonitorAudioTrack error:', err);
    }
  }

  // Single source of truth for forgetting EVERY per-track map entry. Without this,
  // join/leave churn in large meetings leaks entries into the resolution caches
  // (audioTrackToParticipant, lastResolveTime, trackCorrelation, participantTileCache)
  // that disconnectAudioTrack never touched.
  function forgetTrack(trackId) {
    const streamId = trackStreamMap.get(trackId);
    trackStreamMap.delete(trackId);
    audioTrackToParticipant.delete(trackId);
    localAudioBindings.delete(trackId);
    lastResolveTime.delete(trackId);
    trackCorrelation.delete(trackId);
    activeSpeakers.delete(`track:${trackId}`);
    participantTileCache.delete(`track:${trackId}`);
    if (streamId && !Array.from(trackStreamMap.values()).includes(streamId)) {
      participantTileCache.delete(streamId);
    }
    const an = trackAnalysers.get(trackId);
    if (an) {
      try { an.analyser.disconnect(); } catch (_) {}
      trackAnalysers.delete(trackId);
    }
  }

  function disconnectAudioTrack(trackId) {
    const node = audioSources.get(trackId);
    if (node) {
      try { node.disconnect(); } catch (_) {}
      audioSources.delete(trackId);
    }
    const gNode = trackGainNodes.get(trackId);
    if (gNode) {
      try { gNode.disconnect(); } catch (_) {}
      trackGainNodes.delete(trackId);
    }
    const sink = trackSinkEls.get(trackId);
    if (sink) {
      try { sink.srcObject = null; sink.remove(); } catch (_) {}
      trackSinkEls.delete(trackId);
    }
    audioLevels.delete(trackId);
    forgetTrack(trackId);
    try { rebuildAudioGraph(); } catch (err) {
      console.warn('[MeetRecorder] Audio graph rebuild failed during teardown:', err);
    }
  }

  function monitorAudioTrack(track, sourceNode) {
    // Tap volume off the source node already created in connectAndMonitorAudioTrack.
    // Chrome only honors one createMediaStreamSource per remote WebRTC track, so we
    // MUST reuse the existing node instead of creating a new one.
    //
    // Rather than spawning a per-track 10Hz setTimeout loop (N parallel loops in a
    // large meeting), we register the analyser and let a SINGLE shared poller read
    // every track per tick.
    try {
      const { audioCtx } = ensureAudioCtx();
      const analyser = audioCtx.createAnalyser();
      trackAnalysers.set(track.id, { analyser, dataArray: null, track });
      analyser.fftSize = 64;
      sourceNode.connect(analyser);
      trackAnalysers.set(track.id, {
        analyser,
        dataArray: new Uint8Array(analyser.frequencyBinCount),
        track,
      });
      ensureVolumePoll();
    } catch (err) {
      const entry = trackAnalysers.get(track.id);
      try { entry?.analyser.disconnect(); } catch (_) {}
      trackAnalysers.delete(track.id);
      throw err;
    }
  }

  // Single loop that reads ALL remote track analysers plus the local mic once per
  // 100ms tick. Self-stops when nothing is left to monitor.
  function ensureVolumePoll() {
    if (volumePollId) return;
    const tick = () => {
      // Remote tracks
      trackAnalysers.forEach((entry, trackId) => {
        const { analyser, dataArray, track } = entry;
        if (track.readyState !== 'live') {
          removeObservedTrack(trackId);
          return;
        }
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
        const volume = (sum / dataArray.length) / 255;
        audioLevels.set(trackId, volume);
        if (volume > 0.02 && !track.__loggedFirstSound) {
          track.__loggedFirstSound = true;
          console.log(`[MeetRecorder] First non-silent sample on remote track ${trackId} (level=${volume.toFixed(3)})`);
        }
      });

      // Local mic — only meaningful while actively recording it unmuted.
      if (localMicAnalyser && localMicData &&
          isRecording && recordMyMic && !isRecordingMuted &&
          currentLocalMicTrack && currentLocalMicTrack.readyState === 'live') {
        localMicAnalyser.getByteFrequencyData(localMicData);
        let sum = 0;
        for (let i = 0; i < localMicData.length; i++) sum += localMicData[i];
        localMicVolume = (sum / localMicData.length) / 255;
      } else {
        localMicVolume = 0;
      }

      // Keep going only while there's something to watch.
      if (trackAnalysers.size === 0 && !localMicAnalyser) {
        volumePollId = null;
        return;
      }
      volumePollId = setTimeout(tick, 100);
    };
    volumePollId = setTimeout(tick, 100);
  }

  function observeTrackLifetime(track) {
    if (!observedTrackListeners.has(track.id)) {
      const onEnded = () => removeObservedTrack(track.id);
      observedTrackListeners.set(track.id, { track, onEnded });
      track.addEventListener('ended', onEnded);
    }
    ensureTrackSweep();
  }

  // stop() does not dispatch ended. Reconcile independently of recording and
  // analyser setup, so paused recordings and video-only calls also retire tracks.
  function ensureTrackSweep() {
    if (trackSweepId !== null) return;
    const sweep = () => {
      trackSweepId = null;
      audioTracks.forEach(track => {
        if (track.readyState !== 'live') removeObservedTrack(track.id);
      });
      allVideoTracks.slice().forEach(track => {
        if (track.readyState !== 'live') removeObservedTrack(track.id);
      });
      domVideoElements.forEach((video, id) => {
        if (!video.isConnected) domVideoElements.delete(id);
      });
      if (currentLocalMicTrack && currentLocalMicTrack.readyState !== 'live') {
        removeLocalMicTrack();
        currentLocalMicTrack = null;
      }
      if (audioTracks.size || allVideoTracks.length) ensureTrackSweep();
    };
    trackSweepId = setTimeout(sweep, 1000);
  }

  function removeObservedTrack(trackId) {
    const listener = observedTrackListeners.get(trackId);
    if (listener) {
      listener.track.removeEventListener('ended', listener.onEnded);
      observedTrackListeners.delete(trackId);
    }
    const owners = observedTrackOwners.get(trackId);
    owners?.forEach(pc => peerTrackIds.get(pc)?.delete(trackId));
    observedTrackOwners.delete(trackId);

    const wasAudio = audioTracks.delete(trackId);
    if (wasAudio || audioSources.has(trackId) || trackSinkEls.has(trackId)) {
      disconnectAudioTrack(trackId);
      if (wasAudio) postOut('AUDIO_TRACK_REMOVED', { trackId, total: audioTracks.size });
    }
    probeDisposers.get(trackId)?.();
    const idx = allVideoTracks.findIndex(track => track.id === trackId);
    if (idx !== -1) allVideoTracks.splice(idx, 1);
    domVideoElements.delete(trackId);
    const screenIdx = activeScreenShareTracks.findIndex(track => track.id === trackId);
    if (screenIdx !== -1) activeScreenShareTracks.splice(screenIdx, 1);
    if (screenShareTrack?.id === trackId) {
      screenShareTrack = activeScreenShareTracks[activeScreenShareTracks.length - 1] || null;
      if (screenShareTrack) {
        postOut('SCREEN_SHARE_DETECTED', { trackId: screenShareTrack.id, method: 'fallback_active_track' });
      } else {
        postOut('SCREEN_SHARE_ENDED', { trackId, reason: 'track_retired' });
      }
    }
    forgetTrack(trackId);
    if (!audioTracks.size && !allVideoTracks.length && trackSweepId !== null) {
      clearTimeout(trackSweepId);
      trackSweepId = null;
    }
  }

  function addAudioTrack(track) {
    if (track.readyState !== 'live') { removeObservedTrack(track.id); return; }
    if (audioTracks.has(track.id)) return;
    audioTracks.set(track.id, track);
    observeTrackLifetime(track);
    // Prewarm one source and muted sink per live remote track; Stop keeps these.
    connectAndMonitorAudioTrack(track);
    postOut('AUDIO_TRACK_ADDED', { trackId: track.id, total: audioTracks.size });
  }

  // ─── Screen Share Detection & Handling ─────────────────────────────────────
  const SCREEN_SHARE_HINT_RE = /\b(?:present(?:ation|ing)?|screen(?:share|sharing)?|sharing|shared|tab|window|display|monitor|desktop)\b/i;
  const DOM_SCREEN_SHARE_HINT_RE = /^(?:presentation|screen\s*(?:share|sharing)?|shared\s+(?:screen|tab|window)|(?:tab|window|desktop)\s+(?:share|sharing))(?:\s*$|\s*[:(—-]|\s+(?:by|from|for)\b)|\b(?:is|are)\s+presenting\b|\b(?:is|are)\s+sharing\s+(?:(?:their|the|a)\s+)?(?:screen|tab|window)\b/i;
  const CAMERA_HINT_RE = /\b(?:camera|webcam)\b/i;
  const localDisplayTracks = new WeakSet();
  const screenShareHints = new WeakMap();
  const videoProbeChecks = new Map();

  // Remember display-capture tracks even if their preview looks like a self
  // webcam tile. The existing detector still requires a Meet video or receiver.
  const mediaDevices = window.navigator?.mediaDevices;
  const getDisplayMedia = mediaDevices?.getDisplayMedia;
  if (getDisplayMedia) {
    mediaDevices.getDisplayMedia = function (...args) {
      return Reflect.apply(getDisplayMedia, this, args).then(stream => {
        for (const track of stream.getVideoTracks()) localDisplayTracks.add(track);
        return stream;
      });
    };
  }

  function videoContainsTrack(video, track) {
    try {
      return !!video?.isConnected && !!video.srcObject?.getVideoTracks?.().some(t => t.id === track.id);
    } catch (_) { return false; }
  }

  function getScreenShareEvidence(track, vid = null) {
    let settings = {};
    try { settings = track.getSettings?.() || {}; } catch (_) {}
    let hint = localDisplayTracks.has(track) ? 'getDisplayMedia' : null;
    if (!hint && SCREEN_SHARE_HINT_RE.test(track.label || '')) hint = 'label';
    if (!hint && (track.contentHint === 'detail' || track.contentHint === 'text')) hint = 'contentHint';
    if (!hint && settings.displaySurface) hint = 'displaySurface';
    const candidates = [vid, domVideoElements.get(track.id)];
    if (!hint) {
      // Receiver events need camera/presentation semantics even before a DOM
      // candidate has been cached. Inspect only videos carrying this track.
      for (const video of document.querySelectorAll('video')) {
        if (video !== videoProbes.get(track.id) && videoContainsTrack(video, track)) candidates.push(video);
      }
    }
    const videos = [...new Set(candidates)].filter(video => videoContainsTrack(video, track));
    let camera = !!settings.facingMode || track.contentHint === 'motion' || CAMERA_HINT_RE.test(track.label || '');
    if (!hint) {
      // Look past incidental labels (e.g. participant controls) to the presentation region.
      for (const video of videos) {
        const tile = video.closest('[data-participant-id]');
        if (video.closest('[data-self-name]') || (tile && (SELF_MARKER_RE.test(tile.textContent || '') ||
            tile.hasAttribute?.('data-self-name') || tile.querySelector?.('[data-self-name]')))) camera = true;
        if (tile?.querySelectorAll && !tile.querySelector('[data-participant-id]') &&
            (participantMetadata.has(tile.getAttribute('data-participant-id')) || extractNameFromTile(tile))) camera = true;
        const labels = [video.getAttribute('aria-label'), video.closest('[aria-label]')?.getAttribute('aria-label'),
          video.closest('[aria-label*="present" i], [aria-label*="screen" i], [aria-label*="sharing" i], [aria-label*="shared" i]')?.getAttribute('aria-label'),
          video.closest('[aria-label*="camera" i], [aria-label*="webcam" i]')?.getAttribute('aria-label')];
        // A participant-bearing label can match closest() before the actual
        // presentation region. Inspect each ancestor's own label as well.
        for (let parent = video.parentElement; parent && parent !== document.body && parent !== document.documentElement; parent = parent.parentElement) {
          labels.push(parent.getAttribute?.('aria-label'));
        }
        if (labels.some(label => CAMERA_HINT_RE.test(label || ''))) camera = true;
        // UI labels often contain participant names. Words such as "Tab" in
        // "Camera for Tab Hunter" do not describe the media's purpose.
        if (labels.some(label => DOM_SCREEN_SHARE_HINT_RE.test(label || ''))) { hint = 'dom_semantics'; break; }
      }
    }
    // Use a complete decoded pair when available; settings are only a fallback.
    // Layout/viewport size says nothing about the source's resolution.
    const decoded = videos.find(video => video.videoWidth > 0 && video.videoHeight > 0);
    const width = decoded ? decoded.videoWidth : (settings.width || 0);
    const height = decoded ? decoded.videoHeight : (settings.height || 0);
    return { hint, camera: camera && !hint, settings, width, height,
      highResolution: !camera && width >= 1280 && height >= 720 };
  }

  function isLocalCameraPreview(track, vid = null) {
    for (const pc of activePeerConnections) {
      try { if (pc.getSenders().some(sender => sender.track?.id === track.id)) return true; } catch (_) {}
    }
    const videos = vid ? [vid] : document.querySelectorAll('video');
    for (const video of videos) {
      if (!video.isConnected || videoProbes.get(track.id) === video) continue;
      if (!video.srcObject?.getVideoTracks?.().some(t => t.id === track.id)) continue;
      const tile = video.closest('[data-participant-id]');
      if (video.closest('[data-self-name]') || (tile && (SELF_MARKER_RE.test(tile.textContent || '') ||
          tile.hasAttribute?.('data-self-name') || tile.querySelector?.('[data-self-name]')))) return true;
    }
    return false;
  }

  function confirmScreenShare(track, method, extra = {}, hasScreenHint = null) {
    const evidence = getScreenShareEvidence(track);
    if (hasScreenHint === null) hasScreenHint = !!evidence.hint || (!evidence.camera && !!screenShareHints.get(track));
    if (forceNoScreenShare || track.readyState !== 'live') return false;
    if (recordingCanvasStream?.getVideoTracks().some(t => t.id === track.id)) return false;
    if (!hasScreenHint && (evidence.camera || isLocalCameraPreview(track))) return false;
    // A webcam/probe meeting the resolution fallback must not displace a live share.
    if (!hasScreenHint && screenShareTrack?.readyState === 'live' &&
        screenShareTrack.id !== track.id) return false;
    if (hasScreenHint && screenShareHints.get(track) && screenShareTrack?.readyState === 'live' &&
        screenShareTrack.id !== track.id && activeScreenShareTracks.some(candidate => candidate.id === track.id)) {
      const currentEvidence = getScreenShareEvidence(screenShareTrack);
      // Validation of a previously confirmed share is not a new selection.
      // Preserve the selected presentation, including while its first frames load.
      if (!currentEvidence.camera && (screenShareHints.get(screenShareTrack) || currentEvidence.hint)) return true;
    }
    if (hasScreenHint) {
      screenShareHints.set(track, true);
      // Do not revive an older resolution-only camera when the explicit share ends.
      for (let i = activeScreenShareTracks.length - 1; i >= 0; i--) {
        const candidate = activeScreenShareTracks[i];
        if (candidate !== track && !screenShareHints.get(candidate) && !getScreenShareEvidence(candidate).hint) {
          activeScreenShareTracks.splice(i, 1);
          probeDisposers.get(candidate.id)?.();
        }
      }
    }
    if (!activeScreenShareTracks.includes(track)) {
      activeScreenShareTracks.push(track);
    }
    if (screenShareTrack?.id !== track.id) {
      screenShareTrack = track;
      postOut('SCREEN_SHARE_DETECTED', { trackId: track.id, method, ...extra });
    }
    return true;
  }

  function rejectScreenShare(track, reason = 'resolution_below_720p') {
    screenShareHints.delete(track);
    const index = activeScreenShareTracks.indexOf(track);
    if (index !== -1) activeScreenShareTracks.splice(index, 1);
    if (screenShareTrack?.id !== track.id) return;
    screenShareTrack = activeScreenShareTracks[activeScreenShareTracks.length - 1] || null;
    if (screenShareTrack) {
      postOut('SCREEN_SHARE_DETECTED', { trackId: screenShareTrack.id, method: 'fallback_active_track' });
    } else {
      postOut('SCREEN_SHARE_ENDED', { trackId: track.id, reason });
    }
  }

  function clearScreenShare(reason = 'unknown', trackId = null) {
    const hadScreen = !!screenShareTrack;
    activeScreenShareTracks.length = 0;
    domVideoElements.clear();
    screenShareTrack = null;
    if (hadScreen) {
      postOut('SCREEN_SHARE_ENDED', { trackId, reason });
    }
  }

  function getVideoElementForScreenShare(trackId) {
    const probeVid = videoProbes.get(trackId);
    if (probeVid && videoContainsTrack(probeVid, {id: trackId}) && probeVid.readyState >= 2) return probeVid;

    const domVid = domVideoElements.get(trackId);
    if (domVid && videoContainsTrack(domVid, {id: trackId}) && domVid.readyState >= 2) return domVid;

    return null;
  }

  function isLikelyScreenShareVideoElement(vid) {
    if (!vid || !vid.isConnected) return false;
    if ([...videoProbes.values()].includes(vid)) return false;
    const stream = vid.srcObject;
    const track = stream && typeof stream.getVideoTracks === 'function'
      ? stream.getVideoTracks().find(t => t.readyState === 'live')
      : null;
    if (!track || recordingCanvasStream?.getVideoTracks().some(t => t.id === track.id)) return false;
    const evidence = getScreenShareEvidence(track, vid);
    if (!evidence.hint && isLocalCameraPreview(track, vid)) return false;
    return !!evidence.hint || evidence.highResolution;
  }

  function scanDomForScreenShare(force = false) {
    const now = Date.now();
    if (!force && now - lastScreenShareDomScan < 1000) return;
    lastScreenShareDomScan = now;
    if (forceNoScreenShare) return;

    const selected = screenShareTrack;
    const preserveSelected = selected?.readyState === 'live' &&
      (screenShareHints.get(selected) || getScreenShareEvidence(selected).hint);
    const knownShares = new Set(activeScreenShareTracks.map(track => track.id));
    let best = null;
    document.querySelectorAll('video').forEach(vid => {
      if (!isLikelyScreenShareVideoElement(vid)) return;
      const stream = vid.srcObject;
      if (!stream || typeof stream.getVideoTracks !== 'function') return;
      const track = stream.getVideoTracks().find(t => t.readyState === 'live');
      if (!track) return;
      const evidence = getScreenShareEvidence(track, vid);
      const hinted = !!evidence.hint;
      const newlyExplicit = hinted && !screenShareHints.get(track);
      // Virtualization must not make an older known share displace the selected
      // live presentation. A newly discovered explicit source can still win.
      if (preserveSelected && selected.id !== track.id && knownShares.has(track.id) && !newlyExplicit) {
        domVideoElements.set(track.id, vid);
        return;
      }

      const rect = vid.getBoundingClientRect();
      const area = evidence.width * evidence.height || rect.width * rect.height;
      const current = track.id === screenShareTrack?.id;
      if (!best || (hinted !== best.hinted ? hinted : newlyExplicit !== best.newlyExplicit ? newlyExplicit : current !== best.current ? current : area > best.area)) {
        best = {
          vid,
          track,
          resolution: `${evidence.width}x${evidence.height}`,
          settings: evidence.settings,
          hinted, newlyExplicit, current, area,
        };
      }
    });

    if (!best) return;
    domVideoElements.set(best.track.id, best.vid);
    if (!allVideoTracks.find(t => t.id === best.track.id)) {
      addVideoTrack(best.track);
    } else {
      // Meet can reuse a receiver whose camera probe was already retired.
      // Restore owned playback before its presentation tile is virtualized.
      probeVideoTrack(best.track);
    }
    confirmScreenShare(best.track, 'dom_scan', {
      resolution: best.resolution,
      displaySurface: best.settings?.displaySurface,
    }, best.hinted);
  }

  function refreshScreenShareDetection(force = false) {
    if (forceNoScreenShare || (!force && Date.now() - lastScreenShareDomScan < 1000)) return;
    const track = screenShareTrack;
    if (track?.readyState !== 'live' && track) removeObservedTrack(track.id);
    else if (track) {
      const check = videoProbeChecks.get(track.id);
      if (check) check();
      else {
        const evidence = getScreenShareEvidence(track, getVideoElementForScreenShare(track.id));
        const hinted = evidence.hint || screenShareHints.get(track);
        if (evidence.camera || (!hinted && isLocalCameraPreview(track))) rejectScreenShare(track, 'camera_metadata');
        else if (!hinted && evidence.width > 0 && evidence.height > 0 && !evidence.highResolution) rejectScreenShare(track);
      }
    }
    // Receivers can gain presentation metadata without a visible tile or a
    // resize event. Revalidate owned probes and revive retired ones only when
    // explicit evidence exists, so camera probes stay retired.
    allVideoTracks.forEach(candidate => {
      if (candidate === track || candidate.readyState !== 'live') return;
      const check = videoProbeChecks.get(candidate.id);
      if (check) check();
      else if (getScreenShareEvidence(candidate).hint) probeVideoTrack(candidate);
    });
    // New explicit shares must be discoverable even while an inferred video is
    // selected. Validation also observes labels changed after probe timers end.
    scanDomForScreenShare(true);
  }

  function probeVideoTrack(track) {
    if (videoProbes.has(track.id)) {
      videoProbeChecks.get(track.id)?.();
      return;
    }
    
    let timers = [];
    
    const initialEvidence = getScreenShareEvidence(track);
    if (initialEvidence.hint || initialEvidence.highResolution) {
      confirmScreenShare(track, initialEvidence.hint || 'resolution', {
        resolution: `${initialEvidence.width}x${initialEvidence.height}`,
      });
    }
    
    const vid = document.createElement('video');
    vid.style.cssText =
      'position:fixed;opacity:0;pointer-events:none;' +
      'width:1px;height:1px;top:-9999px;left:-9999px;z-index:-1;';
    vid.autoplay    = true;
    vid.muted       = true;
    vid.playsInline = true;
    vid.srcObject   = new MediaStream([track]);
    (document.body || document.documentElement).appendChild(vid);
    videoProbes.set(track.id, vid);
    
    const cleanupProbe = () => {
      timers.forEach(clearTimeout);
      vid.removeEventListener('loadedmetadata', check);
      vid.removeEventListener('resize', check);
      if (vid.isConnected) vid.remove();
      vid.srcObject = null;
      track.removeEventListener('ended', cleanupProbe);
      timers = [];
      if (videoProbes.get(track.id) === vid) videoProbes.delete(track.id);
      if (videoProbeChecks.get(track.id) === check) videoProbeChecks.delete(track.id);
      if (probeDisposers.get(track.id) === cleanupProbe) probeDisposers.delete(track.id);
    };
    probeDisposers.set(track.id, cleanupProbe);
    
    vid.play().catch(() => {});

    const check = () => {
      if (!vid.isConnected || track.readyState !== 'live') return;
      const evidence = getScreenShareEvidence(track, vid);
      const { width: w, height: h } = evidence;
      // Explicit camera/self evidence is sufficient to reject a stale selection
      // even before frames or settings contain any dimensions.
      if (evidence.camera || (!evidence.hint && !screenShareHints.get(track) && isLocalCameraPreview(track))) {
        rejectScreenShare(track, 'camera_metadata');
        cleanupProbe();
        return;
      }
      const hint = evidence.hint || (!evidence.camera && screenShareHints.get(track) ? 'remembered_hint' : null);
      if (hint || (w > 0 && h > 0)) {
        if (hint || evidence.highResolution) {
          const confirmed = confirmScreenShare(track, hint || 'resolution', { resolution: `${w}x${h}` }, !!hint);
          if (!confirmed && !evidence.hint) {
            if (!forceNoScreenShare) rejectScreenShare(track, 'candidate_rejected');
            cleanupProbe();
          }
        } else {
          rejectScreenShare(track);
          console.log(`[MeetRecorder] Track ${track.id} (${w}x${h}) identified as camera. Destroying probe element.`);
          cleanupProbe();
        }
      }
    };

    videoProbeChecks.set(track.id, check);
    vid.addEventListener('loadedmetadata', check);
    vid.addEventListener('resize', check);
    
    // Assign timers after helper definitions to prevent Temporal Dead Zone ReferenceErrors
    timers = [300, 800, 1500, 3000, 6000, 12000].map(d => setTimeout(check, d));

    // Final timeout to clean up probe if it hasn't resolved (e.g. video is off or failed to load)
    const finalTimer = setTimeout(() => {
      if (vid.isConnected && !activeScreenShareTracks.includes(track)) {
        console.log(`[MeetRecorder] Track ${track.id} probe timed out without detecting screen. Cleaning up.`);
        cleanupProbe();
      }
    }, 15000);
    timers.push(finalTimer);

    track.addEventListener('ended', cleanupProbe);
  }

  function addVideoTrack(track) {
    if (track.readyState !== 'live') { removeObservedTrack(track.id); return; }
    if (allVideoTracks.find(t => t.id === track.id)) return;
    allVideoTracks.push(track);
    observeTrackLifetime(track);
    postOut('VIDEO_TRACK_RECEIVED', {
      trackId: track.id, contentHint: track.contentHint,
      label: track.label, total: allVideoTracks.length,
    });
    probeVideoTrack(track);
  }

  function rescanExistingMediaElements() {
    let addedAudio = 0;
    let addedVideo = 0;

    document.querySelectorAll('video, audio').forEach(el => {
      const stream = el.srcObject;
      if (!stream || typeof stream.getTracks !== 'function') return;

      try {
        stream.getAudioTracks().forEach(track => {
          if (track.readyState !== 'live' || audioTracks.has(track.id)) return;
          trackStreamMap.set(track.id, stream.id);
          addAudioTrack(track);
          addedAudio++;
        });

        stream.getVideoTracks().forEach(track => {
          if (track.readyState !== 'live' || allVideoTracks.find(t => t.id === track.id)) return;
          trackStreamMap.set(track.id, stream.id);
          domVideoElements.set(track.id, el);
          addVideoTrack(track);
          addedVideo++;
        });
      } catch (err) {
        console.warn('[MeetRecorder] Existing media rescan skipped an element:', err);
      }
    });

    refreshScreenShareDetection(true);
    postOut('INFO', `Media rescan complete: +${addedAudio} audio, +${addedVideo} video`);
  }

  // ─── RTCPeerConnection Patch & Tracker ─────────────────────────────────────
  const OrigPeerConn = window.RTCPeerConnection;

  function retirePeerConnection(pc) {
    activePeerConnections.delete(pc);
    const ids = peerTrackIds.get(pc);
    peerTrackIds.delete(pc);
    ids?.forEach(trackId => {
      const owners = observedTrackOwners.get(trackId);
      owners?.delete(pc);
      if (!owners?.size) removeObservedTrack(trackId);
    });
    updateLocalMicSource();
  }

  function patchPeerConnection(pc) {
    activePeerConnections.add(pc);
    peerTrackIds.set(pc, new Set());
    pc.addEventListener('connectionstatechange', () => {
      // ICE failure can recover through restart with the same live receivers.
      // Keep their first audio source, priming sink and sender visibility intact.
      if (pc.connectionState === 'closed') {
        retirePeerConnection(pc);
      }
    });
    pc.addEventListener('track', (event) => {
      const { track, streams } = event;
      if (track.readyState !== 'live' || !activePeerConnections.has(pc)) return;
      let owners = observedTrackOwners.get(track.id);
      if (!owners) observedTrackOwners.set(track.id, owners = new Set());
      owners.add(pc);
      peerTrackIds.get(pc).add(track.id);
      if (streams?.[0]) trackStreamMap.set(track.id, streams[0].id);
      if (track.kind === 'audio') addAudioTrack(track);
      else if (track.kind === 'video') addVideoTrack(track);
    });
  }

  // Use Reflect.construct for perfect constructor subclassing and prototype chain stability
  const PatchedRTCPeerConnection = function(config, constraints) {
    const pc = Reflect.construct(OrigPeerConn, [config, constraints], new.target || PatchedRTCPeerConnection);
    patchPeerConnection(pc);
    return pc;
  };
  PatchedRTCPeerConnection.prototype = OrigPeerConn.prototype;
  Object.setPrototypeOf(PatchedRTCPeerConnection, OrigPeerConn);
  
  for (const key of Object.getOwnPropertyNames(OrigPeerConn)) {
    if (key !== 'prototype' && key !== 'length' && key !== 'name') {
      try { PatchedRTCPeerConnection[key] = OrigPeerConn[key]; } catch (_) {}
    }
  }
  window.RTCPeerConnection = PatchedRTCPeerConnection;

  // Patch close on prototype to safely clean up connection tracking
  if (OrigPeerConn.prototype && typeof OrigPeerConn.prototype.close === 'function') {
    const origClose = OrigPeerConn.prototype.close;
    OrigPeerConn.prototype.close = function() {
      const result = origClose.apply(this, arguments);
      retirePeerConnection(this);
      return result;
    };
  }

  // ─── MediaRecorder Mime list ──────────────────────────────────────────────
  const MIME_PRIORITY = [
    'video/x-matroska;codecs=h264,opus',
    'video/webm;codecs=h264,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm',
  ];

  function getBestMime() {
    for (const mime of MIME_PRIORITY) {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    }
    return '';
  }

  // ─── Speaker Mapping & DOM Heuristics ──────────────────────────────────────
  function isRealParticipantName(name) {
    if (!name) return false;
    const clean = name.toLowerCase().trim();
    
    // Length check
    if (clean.length < 2 || clean.length > 30) return false;
    
    // Blacklist exact matches (or exact phrases)
    const exactBlacklist = [
      "you're continuously framed", "2 joined", "0 also invited", "also invited",
      "add people", "meeting details", "host controls", "presentation",
      "your screen", "you are presenting", "you're presenting", "you",
      "people", "chat", "activities", "host control", "meeting info",
      "show info", "raise hand", "react", "send a message", "leave call",
      "hang up", "more options", "turn on", "turn off", "mute", "unmute",
      "captions", "audio settings", "video settings", "settings"
    ];
    if (exactBlacklist.includes(clean)) return false;
    
    // Blacklist keywords anywhere in the name (filters out Google Meet UI buttons/settings)
    const blacklistKeywords = [
      "background", "effect", "option", "pin", "mute", "unmute", "audio", "video",
      "present", "screen", "share", "sharing", "grid", "layout", "host", "control",
      "setting", "close", "minimize", "more", "menu", "participant", "people",
      "chat", "activity", "info", "help", "report", "feedback", "layout", "change"
    ];
    const words = clean.split(/[\s.,:!?()]+/);
    for (const kw of blacklistKeywords) {
      if (words.includes(kw)) return false;
    }
    
    // Blacklist patterns that indicate system text
    const systemPatterns = [
      /^\d+$/,                  // purely digits
      /\d+:\d+/,                // time like "21:41" or "09:41" (matches anywhere)
      /\b(am|pm)\b/i,           // time suffix
      /^\d+\s+(joined|invited|people|others)/, // "2 joined", "0 invited"
      /joined the/,             // "joined the meeting"
      /left the/,               // "left the meeting"
      /continuously framed/,
      /presenting/,
      /presentation/,
      /sharing/,
      /@/,                      // email addresses
      /^\+/                     // phone numbers starting with +
    ];
    for (const regex of systemPatterns) {
      if (regex.test(clean)) return false;
    }
    
    return true;
  }

  let cachedLocalUserInfo = null;

  function cleanLabelText(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function extractNameFromLabel(label) {
    const text = cleanLabelText(label);
    if (!text) return '';

    const patterns = [
      /Google Account:\s*([^(\n]+)/i,
      /(?:Signed in as|Account:)\s*([^(\n]+)/i,
      /^(.*?)(?:\s*\(|$)/,
    ];

    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match && match[1]) {
        const candidate = cleanLabelText(match[1]);
        if (candidate && candidate.toLowerCase() !== 'you') {
          return candidate;
        }
      }
    }

    return '';
  }

  function findRealSelfName() {
    const selectors = [
      'button[aria-label*="Google Account"]',
      'a[aria-label*="Google Account"]',
      '[aria-label*="Google Account"]',
    ];

    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        const label = node.getAttribute('aria-label') || node.title || node.textContent || '';
        const name = extractNameFromLabel(label);
        if (name) return name;
      }
    }

    const selfNameEls = document.querySelectorAll('[data-self-name]');
    for (const el of selfNameEls) {
      const val = cleanLabelText(el.getAttribute('data-self-name') || el.textContent || '');
      if (val && val.toLowerCase() !== 'you' && isRealParticipantName(val)) {
        return val;
      }
    }

    return '';
  }

  // ─── Tile-based participant scraping ──────────────────────────────────────
  // Verified against current (June 2026) Meet DOM via __meetRecDumpDOM:
  //   • [data-participant-id] tiles identify only the currently rendered participants
  //     (Meet virtualizes the rest; tile count is NOT meeting membership)
  //   • Local tile has self-only UI strings: "You're continuously framed",
  //     "Backgrounds and effects", and material icon ligature "frame_person"
  //   • Name lives in the "More options for <Name>" button aria-label, with
  //     fallback to the repeated-name pattern Meet renders as plain text
  //   • Avatar is an <img src*="googleusercontent"> inside the tile
  //   • [data-self-name] no longer exists in current Meet builds
  const SELF_MARKER_RE = /You're continuously framed|Backgrounds and effects|Backgrounds and visual effects|frame_person|visual_effects/;
  const PEOPLE_PANEL_SELECTOR = '[data-panel-id="1"], [data-panel-id="5"]';
  const SPEAKING_MARKER = '[data-is-speaking="true"], [data-speaking="true"], [data-active-speaker="true"], [aria-label="Speaking" i], [aria-label="Currently speaking" i]';
  const NAMED_SPEAKING_MARKER = '[aria-label*=" is speaking" i]';

  function hasSpeakingMarker(element, name) {
    if (element.matches(SPEAKING_MARKER) || element.querySelector(SPEAKING_MARKER)) return true;
    if (!name) return false;
    const label = `${cleanLabelText(name).toLowerCase()} is speaking`;
    const matchesLabel = node => cleanLabelText(node.getAttribute('aria-label')).toLowerCase() === label;
    return matchesLabel(element) || [...element.querySelectorAll(NAMED_SPEAKING_MARKER)].some(matchesLabel);
  }

  function extractNameFromTile(tile) {
    const named = tile.querySelector('[data-participant-name], [data-display-name], [data-self-name]');
    const exposedName = tile.getAttribute('data-participant-name') || tile.getAttribute('data-display-name') ||
      named?.getAttribute('data-participant-name') || named?.getAttribute('data-display-name') ||
      named?.getAttribute('data-self-name') || named?.textContent;
    if (exposedName && isRealParticipantName(exposedName.trim())) return exposedName.trim();

    // First choice: "More options for <Name>" — most reliable name source
    const moreBtn = tile.querySelector('[aria-label^="More options for"], button[aria-label^="More options for"]');
    if (moreBtn) {
      const label = moreBtn.getAttribute('aria-label') || '';
      const m = label.match(/More options for\s+(.+?)(?:\s+Other|\s+\(.+\)|$)/i);
      if (m && m[1]) return m[1].trim();
    }

    // Fallback: textContent. Meet often renders the name doubled and surrounded
    // by UI strings ("frame_person", "more_vert", "Other", "devices").
    let text = (tile.textContent || '').replace(/\s+/g, ' ').trim();
    // Strip known UI noise
    text = text
      .replace(/frame_person/g, '|')
      .replace(/visual_effects/g, '|')
      .replace(/more_vert/g, '|')
      .replace(/You're continuously framed/g, '|')
      .replace(/Backgrounds and (?:visual )?effects/g, '|')
      .replace(/More options for[^|]*/g, '|')
      .replace(/devices?$/g, '|')
      .replace(/Other$/g, '|');
    const parts = text.split('|').map(s => s.trim()).filter(Boolean);
    // The first non-empty part is usually the name (possibly doubled)
    for (const part of parts) {
      // De-duplicate "Satyajit PandaSatyajit Panda" → "Satyajit Panda"
      const half = Math.floor(part.length / 2);
      const name = part.slice(0, half).trim();
      if (name === part.slice(half).trim() && (isRealParticipantName(name) || name.toLowerCase() === 'you')) return name;
      if (isRealParticipantName(part) || part.toLowerCase() === 'you') return part;
    }
    return '';
  }

  function readPeoplePanel(speakingOnly = false) {
    const people = [];
    const rows = [...document.querySelectorAll(PEOPLE_PANEL_SELECTOR)]
      .flatMap(panel => [...panel.querySelectorAll('[role="listitem"][aria-label]')]);
    for (const row of rows) {
      const idNode = row.matches('[data-participant-id]') ? row : row.querySelector('[data-participant-id]');
      const participantId = idNode?.getAttribute('data-participant-id');
      const name = row.getAttribute('aria-label').trim();
      if (speakingOnly && !hasSpeakingMarker(row, name)) continue;
      if (participantId && name && name.length <= 100 && !/^(?:spaces|devices)\//.test(name)) {
        const isSelf = isSelfTile(row) || /\(You\)(?:\s|$)/i.test(`${name} ${row.innerText || ''}`);
        people.push({ participantId, name, avatarUrl: extractAvatarFromTile(row), isSelf });
      }
    }
    return people;
  }

  const originalAvatarUrls = new Map();

  function extractAvatarFromTile(tile) {
    // Prefer the higher-res image inside the tile if present; Meet ships both
    // s31 (sidebar thumbnail) and s200 (avatar bubble in the main view) variants.
    const imgs = tile.querySelectorAll('img[src*="googleusercontent"], img[src*="ggpht.com"]');
    if (!imgs.length) return null;
    let best = imgs[0];
    let bestSize = 0;
    imgs.forEach(img => {
      const m = img.src.match(/=s(\d+)/);
      const size = m ? parseInt(m[1], 10) : 0;
      if (size > bestSize) { bestSize = size; best = img; }
    });
    // Upgrade the chosen URL to s200 in case only a small variant was present.
    const original = best.currentSrc || best.src;
    const preferred = original.replace(/=s\d+/, '=s200');
    if (original !== preferred) {
      originalAvatarUrls.delete(preferred);
      originalAvatarUrls.set(preferred, original);
      if (originalAvatarUrls.size > 200) originalAvatarUrls.delete(originalAvatarUrls.keys().next().value);
    }
    return preferred;
  }

  function getMeetTiles() {
    const out = [];
    document.querySelectorAll('[data-participant-id]').forEach(tile => {
      if (tile.closest(PEOPLE_PANEL_SELECTOR) || tile.querySelector('[data-participant-id]')) return;
      const name = extractNameFromTile(tile);
      const avatarUrl = extractAvatarFromTile(tile);
      if (!name && !avatarUrl) return;
      out.push({
        participantId: tile.getAttribute('data-participant-id'),
        name,
        avatarUrl,
        isSelf: isSelfTile(tile),
      });
    });
    return out;
  }

  function isSelfTile(tile) {
    return SELF_MARKER_RE.test(tile.textContent || '') || tile.hasAttribute('data-self-name') ||
      !!tile.querySelector('[data-self-name]') || extractNameFromTile(tile).toLowerCase() === 'you';
  }

  function getLocalUserInfo(refresh = false, tiles = null) {
    if (cachedLocalUserInfo && !refresh) return cachedLocalUserInfo;

    let name = 'You';
    let avatarUrl = null;

    // PRIMARY: find the self tile via marker text in [data-participant-id]
    const selfTile = (tiles || getMeetTiles()).find(t => t.isSelf);
    if (selfTile) {
      if (selfTile.name) name = selfTile.name;
      if (selfTile.avatarUrl) avatarUrl = selfTile.avatarUrl;
    }

    // SECONDARY: legacy Google Account button (kept as fallback for older Meet builds)
    if (name === 'You' || !avatarUrl) {
      const accountBtn = document.querySelector('a[aria-label*="Google Account"], [aria-label*="Google Account"]');
      if (accountBtn) {
        const label = accountBtn.getAttribute('aria-label') || accountBtn.title || accountBtn.textContent || '';
        const extractedName = extractNameFromLabel(label);
        if (extractedName && name === 'You') name = extractedName;
        const img = accountBtn.querySelector('img');
        if (img && !avatarUrl) avatarUrl = img.src.replace(/=s\d+/, '=s200');
      }
    }

    if (name === 'You') {
      const realName = findRealSelfName();
      if (realName) name = realName;
    }

    // Keep proven self metadata when the self tile is temporarily virtualized.
    const previousName = cachedLocalUserInfo?.name;
    cachedLocalUserInfo = {
      name: name === 'You' ? (cachedLocalUserInfo?.name || name) : name,
      avatarUrl: avatarUrl || cachedLocalUserInfo?.avatarUrl || null,
      participantId: selfTile?.participantId || cachedLocalUserInfo?.participantId || null,
    };
    if (previousName !== cachedLocalUserInfo.name) participantRoutingDirty = true;
    return cachedLocalUserInfo;
  }

  function findNameAndAvatarFromElement(el) {
    // Only extract name/avatar if the element is a video, ensuring we start within a participant tile
    if (!el || el.tagName !== 'VIDEO') return null;

    const tile = el.closest('[data-participant-id]');
    if (tile) return extractNameAndAvatarFromTile(tile);
    
    let parent = el.parentElement;
    let depth = 0;
    // Restrict depth < 4 to prevent leakage out of the participant's specific tile container
    // and explicitly block traversing up to global document levels
    while (parent && parent !== document.body && parent !== document.documentElement && depth < 4) {
      // An ancestor containing another participant/media element is not evidence
      // for this video. Never borrow a sibling's identity from a grid wrapper.
      if (parent.querySelector('[data-participant-id]') || parent.querySelectorAll('video, audio').length > 1) break;
      const img = parent.querySelector('img[src*="googleusercontent"]');
      const fallbackImg = parent.querySelector('img');
      const avatarUrl = img ? img.src : (fallbackImg ? fallbackImg.src : null);
      
      let name = null;
      const nameEl = parent.querySelector('[data-self-name]');
      if (nameEl) {
        const val = (nameEl.getAttribute('data-self-name') || nameEl.textContent || '').trim();
        if (isRealParticipantName(val) || val.toLowerCase() === 'you') {
          name = val;
        }
      }
      
      if (!name) {
        const divs = parent.querySelectorAll('div, span');
        for (const d of divs) {
          // Ignore interactive elements (buttons, menus) overlaid on the tile
          if (d.closest('button, [role="button"], [role="menu"], [role="menuitem"], a')) {
            continue;
          }
          const text = d.textContent.trim();
          if (isRealParticipantName(text) || text.toLowerCase() === 'you') {
            if (d.childNodes.length === 1 && d.childNodes[0].nodeType === Node.TEXT_NODE) {
              name = text;
              break;
            }
          }
        }
      }
      
      if (name || avatarUrl) {
        if (name && name.toLowerCase() === 'you') {
          name = getLocalUserInfo().name || 'You';
        }
        if (name) {
          name = name.replace(/^[;,\s]+|[;,\s]+$/g, '').trim();
        }
        return { name: name || 'Participant', avatarUrl };
      }
      parent = parent.parentElement;
      depth++;
    }
    return null;
  }

  // Bounded page metadata survives tile virtualization; media bindings are
  // refreshed while recording, independently of speech and presentation layout.
  const participantTileCache = new Map();
  const participantMetadata = new Map(); // participantId -> last observed identity
  const PARTICIPANT_TILE_CACHE_MAX = 120;
  let lastTileScanTime = 0;

  function pruneParticipantTileCache() {
    for (const cache of [participantTileCache, participantMetadata]) {
      while (cache.size > PARTICIPANT_TILE_CACHE_MAX) cache.delete(cache.keys().next().value);
    }
  }

  function rememberParticipant(info) {
    if (!info) return null;
    const previous = info.participantId ? participantMetadata.get(info.participantId) : null;
    // Missing metadata during a rerender does not erase an observed avatar.
    // A changed name may indicate reuse of a tile ID; don't keep the old avatar.
    const samePerson = !previous?.name || !info.name || previous.name === info.name;
    const identity = {
      ...info, name: info.name || previous?.name || '',
      avatarUrl: info.avatarUrl || (samePerson ? previous?.avatarUrl : null) || null,
    };
    if (identity.participantId) {
      participantMetadata.delete(identity.participantId);
      participantMetadata.set(identity.participantId, identity);
    }
    if (identity.avatarUrl) getAvatarImage(identity.avatarUrl, true);
    pruneParticipantTileCache();
    return identity;
  }

  function resolveParticipantFromVideoElement(vid, trackId = null) {
    if (!vid || !['VIDEO', 'AUDIO'].includes(vid.tagName) || !vid.srcObject) return null;
    const tile = vid.closest('[data-participant-id]');
    let info;
    if (tile) {
      if (typeof tile.querySelectorAll !== 'function') return null;
      if (tile.querySelector('[data-participant-id]')) return null;
      info = {
        participantId: tile.getAttribute('data-participant-id'),
        name: extractNameFromTile(tile), avatarUrl: extractAvatarFromTile(tile),
        isSelf: isSelfTile(tile),
      };
    } else {
      info = findNameAndAvatarFromElement(vid);
    }
    const identity = rememberParticipant(info);
    if (!identity?.name || identity.name === 'Participant') return null;
    const resolved = { ...identity, source: 'direct' };
    if (vid.srcObject.id) participantTileCache.set(vid.srcObject.id, resolved);
    if (trackId && !isLocalIdentity(resolved)) participantTileCache.set(`track:${trackId}`, resolved);
    pruneParticipantTileCache();
    return resolved;
  }

  function setTrackParticipant(trackId, info) {
    const previous = audioTrackToParticipant.get(trackId);
    if (previous?.name !== info?.name) participantRoutingDirty = true;
    if (previous?.name !== info?.name || previous?.participantId !== info?.participantId || previous?.source !== info?.source) {
      activeSpeakers.delete(`track:${trackId}`);
      trackCorrelation.delete(trackId);
    }
    if (info && !isLocalIdentity(info)) {
      audioTrackToParticipant.set(trackId, info);
      participantTileCache.set(`track:${trackId}`, info);
    } else {
      audioTrackToParticipant.delete(trackId);
      participantTileCache.delete(`track:${trackId}`);
    }
    pruneParticipantTileCache();
  }

  function scanParticipantTiles(force = false) {
    const now = Date.now();
    if (!force && now - lastTileScanTime < 1000) return;
    lastTileScanTime = now;
    const people = readPeoplePanel();
    people.forEach(rememberParticipant);
    const tiles = getMeetTiles();
    tiles.forEach(rememberParticipant);
    localParticipantCached = getLocalUserInfo(true, [...tiles, ...people].map(tile => participantMetadata.get(tile.participantId) || tile));
    if (localParticipantCached.avatarUrl) getAvatarImage(localParticipantCached.avatarUrl, true);

    // Record *all* visible bindings, including missing metadata and conflicts.
    // A reused stream must invalidate an old identity before a new label arrives.
    const observed = new Map();
    function observe(key, info) {
      if (!key) return;
      if (observed.has(key)) {
        const prior = observed.get(key);
        if (!prior || !info || prior.participantId !== info.participantId || prior.name !== info.name) info = null;
      }
      observed.set(key, info);
    }
    const ownedMedia = new Set([...trackSinkEls.values(), ...videoProbes.values()]);
    for (const vid of document.querySelectorAll('video, audio')) {
      if (ownedMedia.has(vid)) continue;
      const stream = vid.srcObject;
      if (!stream) continue;
      const info = resolveParticipantFromVideoElement(vid);
      // Meet's unlabelled playback elements are not participant tiles. They
      // provide no conflicting identity evidence against a labelled video.
      if (!info && !vid.closest('[data-participant-id]')) continue;
      observe(stream.id, info);
      try { for (const track of stream.getTracks()) observe(`track:${track.id}`, info); } catch (_) {}
    }
    observed.forEach((info, key) => {
      if (info && !isLocalIdentity(info)) participantTileCache.set(key, info);
      else participantTileCache.delete(key);
    });

    localAudioBindings.clear();
    audioSources.forEach((_, trackId) => {
      const key = `track:${trackId}`;
      const streamId = trackStreamMap.get(trackId);
      const previous = audioTrackToParticipant.get(trackId);
      let info;
      if (observed.has(key)) info = observed.get(key);
      else if (observed.has(streamId)) info = observed.get(streamId);
      else {
        info = participantTileCache.get(key) || participantTileCache.get(streamId) || previous;
        if (info?.source === 'direct') info = { ...info, source: 'cached' };
      }
      if (info?.participantId && participantMetadata.has(info.participantId)) {
        info = { ...info, ...participantMetadata.get(info.participantId) };
      }
      if (info && isLocalIdentity(info)) { localAudioBindings.add(trackId); info = null; }
      setTrackParticipant(trackId, info);
      if (info?.avatarUrl) getAvatarImage(info.avatarUrl, true);
    });
    pruneParticipantTileCache();
    // Named/VIP outputs also need the newly discovered or reassigned identity.
    if (participantRoutingDirty && isRecording) rebuildAudioGraph();
  }

  // Remote identity must never be borrowed from self UI, including different
  // resolutions of the same Google avatar.
  function isLocalIdentity(info) {
    if (!info) return false;
    if (info.isSelf || info.name?.toLowerCase() === 'you') return true;
    const localInfo = getLocalUserInfo();
    // Proven, distinct tile IDs outrank coincidentally identical names/photos.
    if (info.participantId && localInfo.participantId) return info.participantId === localInfo.participantId;
    if (localInfo.name && info.name && localInfo.name.toLowerCase() === info.name.toLowerCase()) return true;
    const canonicalAvatar = url => url?.replace(/=s\d+/, '=s200');
    return !!localInfo.avatarUrl && !!info.avatarUrl &&
      canonicalAvatar(localInfo.avatarUrl) === canonicalAvatar(info.avatarUrl);
  }

  function getParticipantForTrack(trackId) {
    const targetStreamId = trackStreamMap.get(trackId);
    // Live binding outranks caches so DOM node / stream reuse is observed.
    let observed = false, observedLocal = false, resolved = null;
    const matchedStreams = new Set();
    const ownedMedia = new Set([...trackSinkEls.values(), ...videoProbes.values()]);
    for (const vid of document.querySelectorAll('video, audio')) {
      if (ownedMedia.has(vid)) continue;
      const stream = vid.srcObject;
      if (!stream) continue;
      let hasTrack = false;
      try { hasTrack = stream.getTracks().some(t => t.id === trackId); } catch (_) {}
      if (!hasTrack && (!targetStreamId || stream.id !== targetStreamId)) continue;
      const info = resolveParticipantFromVideoElement(vid);
      if (!info && !vid.closest('[data-participant-id]')) continue;
      if (info && isLocalIdentity(info)) observedLocal = true;
      matchedStreams.add(stream.id);
      if (observed && (!resolved || !info || resolved.participantId !== info.participantId || resolved.name !== info.name)) {
        matchedStreams.forEach(id => participantTileCache.delete(id));
        if (targetStreamId) participantTileCache.delete(targetStreamId);
        setTrackParticipant(trackId, null);
        return null;
      }
      observed = true;
      resolved = info && !isLocalIdentity(info) ? info : null;
    }
    if (observed) {
      if (!resolved) matchedStreams.forEach(id => participantTileCache.delete(id));
      if (observedLocal) localAudioBindings.add(trackId);
      else localAudioBindings.delete(trackId);
      setTrackParticipant(trackId, resolved);
      return resolved;
    }
    const cached = participantTileCache.get(`track:${trackId}`) ||
      participantTileCache.get(targetStreamId) || audioTrackToParticipant.get(trackId);
    return cached && !isLocalIdentity(cached) ? cached : null;
  }

  function stopParticipantIdentityRefresh(session) {
    clearTimeout(session.identityTimer);
    clearTimeout(session.identityWarmupTimer);
    session.identityTimer = session.identityWarmupTimer = null;
    session.identityWarmupFinish?.();
    session.identityWarmupFinish = null;
  }

  async function warmParticipantIdentities(session) {
    scanParticipantTiles(true);
    const pending = [...avatarImageCache.values()].filter(img => !img.complete && img.__meetRecReady);
    if (!pending.length) return;
    // Give already-visible avatars a short head start before capture, with a
    // bounded wait for unavailable/cross-origin images and cancellable START.
    await new Promise(resolve => {
      session.identityWarmupFinish = resolve;
      session.identityWarmupTimer = setTimeout(resolve, 750);
      Promise.all(pending.map(img => img.__meetRecReady)).then(resolve);
    });
    clearTimeout(session.identityWarmupTimer);
    session.identityWarmupTimer = null;
    session.identityWarmupFinish = null;
  }

  function startParticipantIdentityRefresh(session) {
    const tick = () => {
      session.identityTimer = null;
      if (activeRecordingSession !== session || session.state !== 'recording') return;
      try {
        scanParticipantTiles(true);
        refreshScreenShareDetection();
        updateSpeakerCorrelation();
      } catch (err) {
        console.error('[MeetRecorder] Participant identity refresh failed:', err);
      }
      session.identityTimer = setTimeout(tick, 1000);
    };
    session.identityTimer = setTimeout(tick, 1000);
  }

  function clearParticipantIdentities(releaseImages = true) {
    // Identity strings belong to live incoming tracks, not a recording session.
    // Keep proven bindings across Stop/Start and virtualization; retire them in
    // forgetTrack. Session-owned images, speaker history and timers are released.
    const liveBindings = new Map();
    audioSources.forEach((_, trackId) => {
      const info = audioTrackToParticipant.get(trackId) || participantTileCache.get(`track:${trackId}`) ||
        participantTileCache.get(trackStreamMap.get(trackId));
      if (info && !isLocalIdentity(info)) liveBindings.set(trackId, info);
    });
    activeSpeakers.clear();
    audioTrackToParticipant.clear();
    participantTileCache.clear();
    liveBindings.forEach((info, trackId) => {
      audioTrackToParticipant.set(trackId, info);
      participantTileCache.set(`track:${trackId}`, info);
    });
    pruneParticipantTileCache();
    trackCorrelation.clear();
    currentSpeakerHighlight = null;
    currentDomSpeakers.clear();
    lastResolveTime.clear();
    localParticipantCached = null;
    lastTileScanTime = lastLocalResolveTime = lastSpeakerScanTime = lastCorrelationTime = 0;
    if (releaseImages) {
      avatarImageCache.forEach(disposeAvatarImage);
      avatarImageCache.clear();
      originalAvatarUrls.clear();
    }
  }

  function hasSpeakerHighlightColor(value = '') {
    // Computed shadows may contain several colors. Meet's light blue has
    // more red than the older saturated blue, but remains distinctly cool.
    const colors = value.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/g);
    for (const [, red, green, blue, alpha] of colors) {
      if (alpha !== undefined && Number(alpha) === 0) continue;
      const r = Number(red), g = Number(green), b = Number(blue);
      const isBlue = b > 180 && ((b > r * 1.3 && r < 160) || (g - r >= 20 && b - g >= 30));
      const isGreen = g > 150 && g > r * 1.3 && g > b * 1.3 && r < 150 && b < 150;
      if (isBlue || isGreen) return true;
    }
    return false;
  }

  // Helper: check if a DOM element is highlighted as an active speaker (border, outline, box shadow)
  function isElementSpeaking(el) {
    if (!el) return false;
    // Highlight colors are never on buttons or setting panels
    if (el.closest('button, [role="button"], [role="menu"], [role="menuitem"], a')) {
      return false;
    }
    try {
      const style = window.getComputedStyle(el);
      
      const outlineColor = style.outlineColor;
      const outlineStyle = style.outlineStyle;
      const outlineWidth = parseFloat(style.outlineWidth) || 0;
      if (outlineWidth > 0 && outlineStyle !== 'none' && hasSpeakerHighlightColor(outlineColor)) {
        return true;
      }
      
      const borderColor = style.borderColor;
      const borderStyle = style.borderStyle;
      const borderWidth = parseFloat(style.borderWidth) || 0;
      if (borderWidth > 0 && borderStyle !== 'none' && hasSpeakerHighlightColor(borderColor)) {
        return true;
      }
      
      const boxShadow = style.boxShadow;
      if (boxShadow && boxShadow !== 'none' && hasSpeakerHighlightColor(boxShadow)) {
        return true;
      }
    } catch (_) {}
    return false;
  }

  // Helper: extract name and avatar from a participant tile container
  function extractNameAndAvatarFromTile(tileEl) {
    if (!tileEl) return null;
    if (tileEl.hasAttribute('data-participant-id')) {
      const participantId = tileEl.getAttribute('data-participant-id');
      const name = extractNameFromTile(tileEl) || participantMetadata.get(participantId)?.name;
      return name ? {
        name, avatarUrl: extractAvatarFromTile(tileEl),
        participantId, isSelf: isSelfTile(tileEl),
      } : null;
    }
    
    const img = tileEl.querySelector('img[src*="googleusercontent"]');
    const avatarUrl = img ? img.src : null;
    
    let name = null;
    const nameEl = tileEl.querySelector('[data-self-name]');
    if (nameEl) {
      const val = (nameEl.getAttribute('data-self-name') || nameEl.textContent || '').trim();
      if (isRealParticipantName(val) || val.toLowerCase() === 'you') {
        name = val;
      }
    }
    
    if (!name) {
      const divs = tileEl.querySelectorAll('div, span');
      for (const d of divs) {
        // Skip interactive elements (e.g. "Backgrounds and effects" hover buttons)
        if (d.closest('button, [role="button"], [role="menu"], [role="menuitem"], a')) {
          continue;
        }
        const text = d.textContent.trim();
        if (isRealParticipantName(text) || text.toLowerCase() === 'you') {
          if (d.childNodes.length === 1 && d.childNodes[0].nodeType === Node.TEXT_NODE) {
            name = text;
            break;
          }
        }
      }
    }
    
    if (name) {
      if (name.toLowerCase() === 'you') {
        name = findRealSelfName() || 'You';
      }
      name = name.replace(/^[;,\s]+|[;,\s]+$/g, '').trim();
      return { name, avatarUrl };
    }
    return null;
  }

  // Scrapes the DOM for participant tiles highlighted as speaking (excluding local user)
  function scanActiveSpeakersFromDOM(markedSpeakers) {
    const speakers = [];
    // Get all tiles and filter to only leaf-most tiles (to prevent parent container matching leakage)
    const allTiles = Array.from(document.querySelectorAll('[data-participant-id]'));
    const tiles = allTiles.filter(tile => !tile.closest(PEOPLE_PANEL_SELECTOR) && !tile.querySelector('[data-participant-id]'));
    
    for (const tile of tiles) {
      // Exclude local self-preview tile to prevent remote audio tracks from correlating to the local user
      if (isSelfTile(tile)) {
        continue;
      }

      const participantId = tile.getAttribute('data-participant-id');
      const name = extractNameFromTile(tile) || participantMetadata.get(participantId)?.name;
      if (!name || name === 'Participant' || name.toLowerCase() === 'you') continue;
      const parent = tile.parentElement;
      // Meet can put the indicator on an outer wrapper. Use it only when it
      // belongs to this tile, so a grid highlight can't label its children.
      const parentId = parent?.getAttribute('data-participant-id') || parent?.getAttribute('data-requested-participant-id');
      const hasTileWrapper = parent && parent !== document.body && (!parentId || parentId === participantId) &&
        (parent.children.length === 1 || (parentId && parent.querySelectorAll('[data-participant-id]').length === 1));
      const explicitlySpeaking = hasSpeakingMarker(tile, name) || (hasTileWrapper && hasSpeakingMarker(parent, name));
      let speaking = explicitlySpeaking || isElementSpeaking(tile) || (hasTileWrapper && isElementSpeaking(parent));
      if (!speaking) {
        const children = tile.children;
        outer:
        for (let i = 0; i < children.length; i++) {
          if (isElementSpeaking(children[i])) { speaking = true; break; }
          const grandkids = children[i].children;
          for (let j = 0; j < grandkids.length; j++) {
            if (isElementSpeaking(grandkids[j])) { speaking = true; break outer; }
          }
        }
      }
      if (!speaking) continue;
      const info = { participantId, name, avatarUrl: extractAvatarFromTile(tile), isSelf: false };
      if (isLocalIdentity(info)) continue;
      const speaker = rememberParticipant(info);
      speakers.push(speaker);
      if (explicitlySpeaking) markedSpeakers.set(participantId, speaker);
    }
    return speakers;
  }

  function getOnlyRemoteParticipant() {
    // The visible grid alone can omit participants. Require Meet's total as
    // well as distinct profiles for the local and remote participants.
    const peopleButton = document.querySelector('button[aria-label^="Show everyone"], button[aria-label^="People ("]');
    if (!peopleButton) return null;
    const label = peopleButton.getAttribute('aria-label');
    if (!/^(?:Show everyone|People) \(2\)$/.test(label) &&
        !(label === 'Show everyone' && peopleButton.textContent.trim() === '2')) return null;

    const profiles = new Map();
    for (const info of [...readPeoplePanel(), ...getMeetTiles()]) {
      if (info.participantId) profiles.set(info.participantId, rememberParticipant(info));
    }
    if (profiles.size !== 2) return null;
    const [first, second] = profiles.values();
    if (first.isSelf === second.isSelf) return null;
    const remote = first.isSelf ? second : first;
    return remote.name && !isLocalIdentity(remote) ? remote : null;
  }

  // ─── Drawing Utilities ────────────────────────────────────────────────────
  const avatarImageCache = new Map();
  const AVATAR_CACHE_MAX = 50;
  const AVATAR_RETRY_DELAY_MS = 5000;
  const AVATAR_LOAD_TIMEOUT_MS = 10000;
  function disposeAvatarImage(img) {
    img.__meetRecFinish?.();
    img.__meetRecFinish = null;
    img.onload = img.onerror = null;
    img.src = '';
  }

  function getAvatarImage(url, prefetch = false) {
    if (!url) return null;
    if (avatarImageCache.has(url)) {
      const cached = avatarImageCache.get(url);
      // Refresh LRU recency.
      avatarImageCache.delete(url);
      avatarImageCache.set(url, cached);
      if (cached.complete && cached.naturalWidth > 0) return cached;
      const retryAt = cached.complete ? cached.__meetRecRetryAt : cached.__meetRecStartedAt + AVATAR_LOAD_TIMEOUT_MS;
      if (Date.now() < retryAt) return null;
      // Retry transient failures and stalled requests on the existing refresh
      // loop. Detach the previous image so late callbacks cannot affect a retry.
      disposeAvatarImage(cached);
      avatarImageCache.delete(url);
    }
    // Passive preloading must not evict the same loaded photos every scan in
    // large meetings. Actual speaker drawing can replace an LRU entry on demand.
    if (prefetch && avatarImageCache.size >= AVATAR_CACHE_MAX) return null;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.__meetRecStartedAt = Date.now();
    img.__meetRecRetryAt = img.__meetRecStartedAt + AVATAR_RETRY_DELAY_MS;
    img.__meetRecReady = new Promise(resolve => { img.__meetRecFinish = resolve; });
    img.onload = img.onerror = () => {
      if (!img.naturalWidth) img.__meetRecRetryAt = Date.now() + AVATAR_RETRY_DELAY_MS;
      img.__meetRecFinish?.();
      img.__meetRecFinish = null;
      img.onload = img.onerror = null;
    };
    img.src = url;
    avatarImageCache.set(url, img);
    // Evict oldest entries once over the cap (Map preserves insertion order).
    while (avatarImageCache.size > AVATAR_CACHE_MAX) {
      const oldestKey = avatarImageCache.keys().next().value;
      disposeAvatarImage(avatarImageCache.get(oldestKey));
      avatarImageCache.delete(oldestKey);
    }
    return img.complete && img.naturalWidth > 0 ? img : null;
  }

  function drawWrappedText(ctx, text, x, y, maxWidth, lineHeight) {
    const words = text.split(' ');
    let line = '';
    const lines = [];
    
    for (let n = 0; n < words.length; n++) {
      let testLine = line + words[n] + ' ';
      let metrics = ctx.measureText(testLine);
      let testWidth = metrics.width;
      if (testWidth > maxWidth && n > 0) {
        lines.push(line.trim());
        line = words[n] + ' ';
      } else {
        line = testLine;
      }
    }
    lines.push(line.trim());
    
    // Ensure each line fits within maxWidth (truncate if single word is too long)
    for (let i = 0; i < lines.length; i++) {
      if (ctx.measureText(lines[i]).width > maxWidth) {
        let l = lines[i];
        while (l.length > 0 && ctx.measureText(l + '...').width > maxWidth) {
          l = l.slice(0, -1);
        }
        lines[i] = l + '...';
      }
    }
    
    // Draw at most 2 lines
    if (lines.length > 2) {
      let secondLine = lines[1];
      if (!secondLine.endsWith('...')) {
        secondLine = secondLine + '...';
      }
      while (secondLine.length > 4 && ctx.measureText(secondLine).width > maxWidth) {
        secondLine = secondLine.slice(0, -4) + '...';
      }
      lines[1] = secondLine;
    }
    
    const drawLines = lines.slice(0, 2);
    const offset = drawLines.length === 1 ? lineHeight / 2 : 0;
    drawLines.forEach((l, i) => {
      ctx.fillText(l, x, y + offset + i * lineHeight);
    });
  }

  function drawAvatar(ctx, x, y, size, name, avatarUrl, borderStyle = '#ffffff', borderWidth = 3) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(x + size/2, y + size/2, size/2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    
    const preferred = getAvatarImage(avatarUrl);
    const fallback = originalAvatarUrls.get(avatarUrl);
    const img = preferred || (avatarImageCache.get(avatarUrl)?.complete && fallback ? getAvatarImage(fallback) : null);
    if (img) {
      ctx.drawImage(img, x, y, size, size);
    } else {
      const colors = ['#5b67f5', '#22c55e', '#ef4444', '#f59e0b', '#7c3aed', '#ec4899', '#06b6d4'];
      let hash = 0;
      for (let i = 0; i < name.length; i++) {
        hash = name.charCodeAt(i) + ((hash << 5) - hash);
      }
      const color = colors[Math.abs(hash) % colors.length];
      ctx.fillStyle = color;
      ctx.fillRect(x, y, size, size);
      
      ctx.fillStyle = '#ffffff';
      ctx.font = `bold ${Math.floor(size * 0.45)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(name.charAt(0).toUpperCase(), x + size/2, y + size/2);
    }
    ctx.restore();
    
    if (borderStyle && borderWidth > 0) {
      ctx.beginPath();
      ctx.arc(x + size/2, y + size/2, size/2 - borderWidth/2, 0, Math.PI * 2);
      ctx.strokeStyle = borderStyle;
      ctx.lineWidth = borderWidth;
      ctx.stroke();
    }
  }

  function drawRoundedRect(ctx, x, y, width, height, radius, fill, stroke) {
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + width - radius, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
    ctx.lineTo(x + width, y + height - radius);
    ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
    ctx.lineTo(x + radius, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
    if (fill) ctx.fill();
    if (stroke) ctx.stroke();
  }

  function drawImageCover(ctx, img, targetW, targetH) {
    const imgW = img.naturalWidth || img.width || targetW;
    const imgH = img.naturalHeight || img.height || targetH;
    
    const targetRatio = targetW / targetH;
    const imgRatio = imgW / imgH;
    
    let drawW = imgW;
    let drawH = imgH;
    let sx = 0;
    let sy = 0;
    
    if (imgRatio > targetRatio) {
      drawW = imgH * targetRatio;
      sx = (imgW - drawW) / 2;
    } else {
      drawH = imgW / targetRatio;
      sy = (imgH - drawH) / 2;
    }
    ctx.drawImage(img, sx, sy, drawW, drawH, 0, 0, targetW, targetH);
  }

  function drawVideoFit(ctx, vid, targetW, targetH, left = 0, top = 0) {
    const videoW = vid.videoWidth || targetW;
    const videoH = vid.videoHeight || targetH;
    
    const targetRatio = targetW / targetH;
    const videoRatio = videoW / videoH;
    
    let drawW = targetW;
    let drawH = targetH;
    let x = 0;
    let y = 0;
    
    if (videoRatio > targetRatio) {
      drawH = targetW / videoRatio;
      y = (targetH - drawH) / 2;
    } else {
      drawW = targetH * videoRatio;
      x = (targetW - drawW) / 2;
    }
    
    ctx.fillStyle = '#000000';
    ctx.fillRect(left, top, targetW, targetH);
    
    ctx.drawImage(vid, x + left, y + top, drawW, drawH);
  }

  function getCameraTiles(session, now) {
    if (!session?.captureWebcams) return [];
    if (now >= session.nextCameraScan) {
      session.nextCameraScan = now + 500;
      const ownedVideos = new Set(videoProbes.values());
      session.cameraTiles = [...document.querySelectorAll('video')].flatMap(video => {
        if (ownedVideos.has(video)) return [];
        const tile = video.closest('[data-participant-id]');
        const participantId = tile?.getAttribute('data-participant-id');
        const track = video.srcObject?.getVideoTracks?.()[0];
        if (!participantId || !track || !getScreenShareEvidence(track, video).camera) return [];
        return [{ video, track, tile, participantId }];
      });
    }
    const shown = new Set();
    const tracks = new Set();
    return session.cameraTiles.filter(({ video, track, tile, participantId }) => {
      if (shown.has(participantId) || tracks.has(track.id) ||
          (!forceNoScreenShare && track.id === screenShareTrack?.id) || track.readyState !== 'live' || track.muted || !track.enabled ||
          video.readyState < 2 || !video.videoWidth || !video.videoHeight || video.paused ||
          video.closest('[data-participant-id]') !== tile || tile.getAttribute('data-participant-id') !== participantId ||
          !videoContainsTrack(video, track)) return false;
      shown.add(participantId);
      tracks.add(track.id);
      return true;
    });
  }

  function drawCameraTiles(ctx, cameras, top, height) {
    const columns = Math.min(cameras.length, Math.ceil(Math.sqrt(cameras.length * lockedWidth / height * 9 / 16)));
    const rows = Math.ceil(cameras.length / columns);
    const tileWidth = Math.min(lockedWidth / columns, height / rows * 16 / 9);
    const tileHeight = tileWidth * 9 / 16;
    const gap = Math.min(tileHeight * 0.06, 12);
    for (const [index, { video }] of cameras.entries()) {
      const row = Math.floor(index / columns);
      const rowCount = Math.min(columns, cameras.length - row * columns);
      const x = (lockedWidth - rowCount * tileWidth) / 2 + (index % columns) * tileWidth + gap / 2;
      const y = top + (height - rows * tileHeight) / 2 + row * tileHeight + gap / 2;
      drawVideoFit(ctx, video, tileWidth - gap, tileHeight - gap, x, y);
    }
  }

  // ─── Speakers Overlay Composition ──────────────────────────────────────────
  const SPEAKER_OVERLAY_HOLD_MS = 400;
  const activeSpeakers = new Map();
  const lastResolveTime = new Map(); // trackId -> timestamp
  let localParticipantCached = null;
  let lastLocalResolveTime = 0;
  let lastLocalMicCheckTime = 0;
  const trackCorrelation = new Map(); // trackId -> Map(name -> score)
  let lastSpeakerScanTime = 0;
  let lastCorrelationTime = 0;
  let currentSpeakerHighlight = null;
  const currentDomSpeakers = new Map();

  function updateSpeakerCorrelation() {
    const now = Date.now();
    // Correlation must keep running while speaker cards are hidden or paused.
    if (now - lastSpeakerScanTime >= 200) {
      lastSpeakerScanTime = now;
      currentSpeakerHighlight = null;
      currentDomSpeakers.clear();
      try {
        // Direct media bindings outrank correlation. Continue checking correlated
        // tracks, since Meet can reuse a receiver for another camera-off speaker.
        const activeTracks = [];
        let audibleTracks = 0;
        audioSources.forEach((srcNode, trackId) => {
          const level = audioLevels.get(trackId) || 0;
          if (level > 0.015) audibleTracks++;
          const info = audioTrackToParticipant.get(trackId);
          if (level > 0.015 && !localAudioBindings.has(trackId) && (!info || info.source !== 'direct')) {
            activeTracks.push(trackId);
          }
        });

        const candidates = new Map();
        if (activeTracks.length > 0) {
          // Read the roster first so a camera-off tile can inherit its photo.
          for (const info of readPeoplePanel(true)) {
            if (!isLocalIdentity(info)) currentDomSpeakers.set(info.participantId, rememberParticipant(info));
          }
          const highlightedTiles = scanActiveSpeakersFromDOM(currentDomSpeakers);
          for (const [id, speaker] of currentDomSpeakers) candidates.set(id, speaker);
          for (const speaker of highlightedTiles) candidates.set(speaker.participantId, speaker);
          // Use the visual highlights when all candidates can be accounted for.
          // If the highlights disagree, retain only the explicit speaking markers.
          if (candidates.size <= audibleTracks) {
            for (const [id, speaker] of candidates) currentDomSpeakers.set(id, speaker);
          }
        }

        // Overlapping speech/highlights cannot tell which track belongs to which
        // tile. Require repeated one-track/one-tile observations before binding.
        if (audibleTracks === 1 && activeTracks.length === 1 && candidates.size === 1 && localMicVolume <= 0.015) {
          const trackId = activeTracks[0], speaker = candidates.values().next().value;
          currentSpeakerHighlight = { trackId, speaker };
          const identityKey = speaker.participantId || speaker.name;
          if (!trackCorrelation.get(trackId)?.has(identityKey)) {
            trackCorrelation.clear();
            lastCorrelationTime = 0;
          }
          // Check visual evidence more frequently than we commit audio mappings.
          if (now - lastCorrelationTime < 500) return;
          lastCorrelationTime = now;
          const scores = trackCorrelation.get(trackId) || new Map();
          trackCorrelation.set(trackId, scores);
          const nextScore = (scores.get(identityKey) || 0) + 1;
          scores.set(identityKey, nextScore);
          if (nextScore >= 3) {
            const resolvedData = { ...rememberParticipant(speaker), source: 'correlation' };
            setTrackParticipant(trackId, resolvedData);
            if (participantRoutingDirty) rebuildAudioGraph();
          }
        } else {
          trackCorrelation.clear();
          if (candidates.size === 0 && audibleTracks === 1 && activeTracks.length === 1 &&
              localMicVolume <= 0.015 && !screenShareTrack) {
            const speaker = getOnlyRemoteParticipant();
            if (speaker) currentSpeakerHighlight = { trackId: activeTracks[0], speaker };
          }
        }
      } catch (err) {
        console.error('[MeetRecorder] Correlation logic error:', err);
      }
    }

  }

  function renderSpeakersOverlay(ctx, presentationStrip = 0) {
    const now = Date.now();
    scanParticipantTiles();
    updateSpeakerCorrelation();
    
    // 1. Process local mic volume (cached & throttled to avoid layout thrashing)
    if (localMicVolume > 0.015) {
      if (!localParticipantCached || (now - lastLocalResolveTime > 3000)) {
        lastLocalResolveTime = now;
        localParticipantCached = getLocalUserInfo();
      }
      
      activeSpeakers.set('local', {
        name: localParticipantCached.name,
        avatarUrl: localParticipantCached.avatarUrl,
        lastSpokenTime: now
      });
    }
    
    // 2. Process active WebRTC volume detection levels for remote tracks (throttled DOM lookups)
    audioSources.forEach((srcNode, trackId) => {
      const level = audioLevels.get(trackId) || 0;
      if (level > 0.015) {
        let resolved = audioTrackToParticipant.get(trackId);

        // Reject any cached resolution that points at the local user — it's a
        // misattribution from an earlier DOM walk. Forces re-resolution.
        if (resolved && isLocalIdentity(resolved)) {
          audioTrackToParticipant.delete(trackId);
          resolved = null;
        }

        if (!resolved) {
          // Throttle DOM resolution attempts to once every 3 seconds per track
          const lastTry = lastResolveTime.get(trackId) || 0;
          if (now - lastTry > 3000) {
            lastResolveTime.set(trackId, now);
            const pInfo = getParticipantForTrack(trackId);
            if (pInfo && pInfo.name && pInfo.name !== 'Participant') {
              resolved = pInfo;
              setTrackParticipant(trackId, resolved);
            }
          }
          if (!resolved) {
            const cachedByTrack = participantTileCache.get(`track:${trackId}`);
            if (cachedByTrack && !isLocalIdentity(cachedByTrack)) {
              resolved = cachedByTrack;
              audioTrackToParticipant.set(trackId, resolved);
            }
          }
        }

        // ALWAYS render something when we hear audio, even if the name hasn't
        // been resolved yet. Otherwise the user sees nothing for remote speakers
        // whose video tile isn't currently rendered (camera off, off-screen, etc).
        // Use the trackId as a stable key so the card stays put while we resolve.
        // Render a single, unambiguous highlight immediately. Audio routing
        // still requires the repeated observations in updateSpeakerCorrelation.
        if (resolved?.source !== 'direct' && currentSpeakerHighlight?.trackId === trackId && localMicVolume <= 0.015) {
          resolved = currentSpeakerHighlight.speaker;
        }
        const speakerKey = `track:${trackId}`;
        const displayName = resolved ? resolved.name : 'Speaker';
        const avatarUrl = resolved ? resolved.avatarUrl : null;
        
        activeSpeakers.set(speakerKey, {
          name: displayName,
          avatarUrl,
          participantId: resolved?.participantId || null,
          lastSpokenTime: now,
        });
      }
    });
    
    // 3. Keep cards visible through short gaps in speech.
    const speakersToShow = [];
    const unidentifiedSpeakers = [];
    const shownIdentities = new Set();
    activeSpeakers.forEach((speaker, name) => {
      if (now - speaker.lastSpokenTime < SPEAKER_OVERLAY_HOLD_MS) {
        if (!speaker.participantId && speaker.name === 'Speaker') {
          unidentifiedSpeakers.push(speaker);
          return;
        }
        // Several live tracks may belong to one participant. Keep per-track
        // ownership/retirement, while rendering one card for a known identity.
        const identity = speaker.participantId || speaker.name;
        if (!shownIdentities.has(identity)) {
          shownIdentities.add(identity);
          speakersToShow.push(speaker);
        }
      } else {
        activeSpeakers.delete(name);
      }
    });

    // Meet can identify who is speaking even when overlapping incoming tracks
    // cannot be assigned to individual people. Use that evidence for video only.
    let remainingUnidentified = unidentifiedSpeakers.length;
    for (const [participantId, speaker] of currentDomSpeakers) {
      if (remainingUnidentified === 0) break;
      if (shownIdentities.has(participantId)) continue;
      speakersToShow.push({ ...speaker, lastSpokenTime: now });
      remainingUnidentified--;
    }
    speakersToShow.push(...unidentifiedSpeakers.slice(0, remainingUnidentified));
    
    if (speakersToShow.length === 0) return;

    if (presentationStrip) {
      const speakers = speakersToShow.sort((a, b) => b.lastSpokenTime - a.lastSpokenTime).slice(0, 4);
      const height = presentationStrip;
      const width = Math.min(height * 4, lockedWidth / speakers.length);
      const start = (lockedWidth - speakers.length * width) / 2;
      ctx.save();
      ctx.fillStyle = '#150d18';
      ctx.fillRect(0, 0, lockedWidth, height);
      for (const [index, speaker] of speakers.entries()) {
        const x = start + index * width;
        drawAvatar(ctx, x + height * 0.18, height * 0.15, height * 0.7, speaker.name, speaker.avatarUrl, '#d8b4fe', 1);
        ctx.fillStyle = '#ffffff';
        ctx.font = `bold ${Math.max(1, Math.floor(height * 0.32))}px sans-serif`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(speaker.name, x + height, height / 2, width - height * 1.1);
      }
      ctx.restore();
      return;
    }
    
    // 4. Render vertical cards in a beautiful centered grid with dynamic sizing
    const useCompact = speakersToShow.length > 4;
    
    const cardW = useCompact ? 140 : 180;
    const cardH = useCompact ? 170 : 220;
    const avatarSize = useCompact ? 70 : 100;
    const radius = useCompact ? 28 : 40;
    const fontSize = useCompact ? 13 : 16;
    const lineHeight = useCompact ? 16 : 20;
    const gapX = useCompact ? 16 : 24;
    const gapY = useCompact ? 16 : 24;
    
    const cols = useCompact ? 4 : speakersToShow.length;
    const rows = Math.ceil(speakersToShow.length / cols);
    const totalH = rows * cardH + (rows - 1) * gapY;
    const startY = Math.max(100, (lockedHeight - totalH) / 2);
    
    speakersToShow.forEach((speaker, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      
      // Centering row elements dynamically (perfect balance for odd numbers)
      const cardsInRow = (row === rows - 1) ? (speakersToShow.length - row * cols) : cols;
      const rowW = cardsInRow * cardW + (cardsInRow - 1) * gapX;
      const rowStartX = (lockedWidth - rowW) / 2;
      
      const x = rowStartX + col * (cardW + gapX);
      const y = startY + row * (cardH + gapY);
      
      const isSpeaking = (now - speaker.lastSpokenTime) < 300;
      
      ctx.save();
      
      // Shadow settings
      if (isSpeaking) {
        ctx.shadowColor = 'rgba(216, 180, 254, 0.45)'; // Lavender glow
        ctx.shadowBlur = useCompact ? 16 : 24;
      } else {
        ctx.shadowColor = 'rgba(0, 0, 0, 0.6)'; // Normal dark shadow
        ctx.shadowBlur = useCompact ? 12 : 16;
      }
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 8;
      
      // Card background and border
      ctx.fillStyle = '#150d18'; // Dark plum
      if (isSpeaking) {
        ctx.strokeStyle = '#d8b4fe'; // Lavender border
        ctx.lineWidth = useCompact ? 3 : 4;
      } else {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)'; // Subtle border
        ctx.lineWidth = 2;
      }
      
      // Draw card
      drawRoundedRect(ctx, x, y, cardW, cardH, radius, true, true);
      
      ctx.restore();
      
      // Avatar
      const avatarX = x + (cardW - avatarSize) / 2;
      const avatarY = y + (useCompact ? 16 : 24);
      drawAvatar(ctx, avatarX, avatarY, avatarSize, speaker.name, speaker.avatarUrl, 'rgba(255, 255, 255, 0.85)', useCompact ? 2 : 3);
      
      // Speaker Name
      ctx.fillStyle = '#ffffff';
      ctx.font = `bold ${fontSize}px "Inter", "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      
      const nameY = y + (useCompact ? 16 : 24) + avatarSize + (useCompact ? 12 : 16);
      const nameMaxW = cardW - 24;
      
      drawWrappedText(ctx, speaker.name, x + cardW / 2, nameY, nameMaxW, lineHeight);
    });
  }

  // ─── Compositor Frame Tick ──────────────────────────────────────────────────
  function drawCompositorFrame() {
    if (!isRecording || (mediaRecorder && mediaRecorder.state === 'paused')) return;
    
    const now = Date.now();
    if (now - lastLocalMicCheckTime > 500) {
      lastLocalMicCheckTime = now;
      updateLocalMicSource();
    }

    try {
      let showingScreen = false;
      let shareTop = 0;
      refreshScreenShareDetection();
      const cameras = getCameraTiles(activeRecordingSession, now);
      const speakerStrip = Math.floor(Math.min(lockedHeight * 0.075, lockedWidth / 12));
      if (!forceNoScreenShare && screenShareTrack && screenShareTrack.readyState === 'live') {
        const probeVid = getVideoElementForScreenShare(screenShareTrack.id);
        if (probeVid) {
          shareTop = cameras.length ? Math.round(lockedHeight / 4) : speakerStrip;
          canvasCtx.fillStyle = '#150d18';
          canvasCtx.fillRect(0, 0, lockedWidth, shareTop);
          drawVideoFit(canvasCtx, probeVid, lockedWidth, lockedHeight - shareTop, 0, shareTop);
          showingScreen = true;
        }
      }
      
      if (!showingScreen) {
        const isBgReady = bgLoaded || (bgImg.complete && bgImg.naturalWidth > 0);
        if (isBgReady) {
          drawImageCover(canvasCtx, bgImg, lockedWidth, lockedHeight);
        } else {
          canvasCtx.fillStyle = '#0d0f1a';
          canvasCtx.fillRect(0, 0, lockedWidth, lockedHeight);
        }
      }
      
      if (cameras.length) {
        drawCameraTiles(canvasCtx, cameras, speakerStrip,
          (showingScreen ? shareTop : lockedHeight) - speakerStrip);
      }
      // Keep presentation geometry fixed through pauses in speech.
      renderSpeakersOverlay(canvasCtx, cameras.length || showingScreen ? speakerStrip : 0);
      
    } catch (err) {
      console.error('[MeetRecorder] Compositor loop error:', err);
    }
  }

  // ─── Compositor Loop Helpers ────────────────────────────────────────────────
  function startCompositorLoop(callback) {
    stopCompositorLoop();
    let workerUrl = null;
    try {
      const workerCode = `
        let timer = null;
        self.onmessage = (e) => {
          if (e.data === 'start') {
            if (timer) clearInterval(timer);
            timer = setInterval(() => self.postMessage('tick'), 1000 / 30);
          } else if (e.data === 'stop') {
            if (timer) { clearInterval(timer); timer = null; }
          }
        };
      `;
      workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
      timerWorker = new Worker(workerUrl);
      timerWorker.onmessage = e => { if (e.data === 'tick') callback(); };
      timerWorker.postMessage('start');
    } catch (err) {
      stopCompositorLoop();
      console.warn('[MeetRecorder] Worker timer unavailable; using page timer:', err);
      canvasIntervalId = setInterval(callback, 1000 / 30);
    } finally {
      if (workerUrl) URL.revokeObjectURL(workerUrl);
    }
  }

  function stopCompositorLoop() {
    if (timerWorker) {
      try { timerWorker.postMessage('stop'); } catch (_) {}
      try { timerWorker.terminate(); } catch (_) {}
      timerWorker.onmessage = null;
      timerWorker = null;
    }
    if (canvasIntervalId !== null) {
      clearInterval(canvasIntervalId);
      canvasIntervalId = null;
    }
  }

  // Incoming availability is independent of the generated compositor/mixer and
  // of audible volume: a silent microphone or static presentation is still live.
  function hasIncomingMeetingMedia() {
    const local = new Set();
    for (const pc of activePeerConnections) {
      try { for (const sender of pc.getSenders()) if (sender.track) local.add(sender.track.id); } catch (_) {}
    }
    if (currentLocalMicTrack) local.add(currentLocalMicTrack.id);
    for (const track of [...audioTracks.values(), ...allVideoTracks]) {
      if (track.readyState !== 'live' || track.muted || local.has(track.id)) continue;
      const owners = observedTrackOwners.get(track.id);
      if (owners?.size) {
        if ([...owners].some(pc => activePeerConnections.has(pc) && !['closed', 'failed', 'disconnected'].includes(pc.connectionState))) return true;
      } else {
        // DOM recovery for a connection established before this script loaded.
        // Hidden extension sinks/probes and local previews cannot extend a call.
        for (const el of document.querySelectorAll('video, audio')) {
          if (!el.isConnected || [...trackSinkEls.values()].includes(el) || [...videoProbes.values()].includes(el)) continue;
          const tile = el.closest?.('[data-participant-id]');
          if (tile && (SELF_MARKER_RE.test(tile.textContent || '') || tile.querySelector?.('[data-self-name]') || tile.hasAttribute?.('data-self-name'))) continue;
          if (el.srcObject?.getTracks?.().some(t => t.id === track.id)) return true;
        }
      }
    }
    return false;
  }

  function monitorMeetingMedia(session) {
    const tick = () => {
      session.activityTimer = null;
      if (activeRecordingSession !== session || session.state !== 'recording') return;
      if (hasIncomingMeetingMedia()) {
        if (session.lossAt !== null) postOut('MEETING_ACTIVITY', { recordingId: session.id, state: 'activity_restored', message: 'Meeting media restored; recording continues.' });
        session.lossAt = null;
        session.lossSeconds = null;
      } else {
        if (session.lossAt === null) session.lossAt = Date.now();
        const remaining = Math.max(0, Math.ceil((10000 - (Date.now() - session.lossAt)) / 1000));
        if (remaining !== session.lossSeconds) postOut('MEETING_ACTIVITY', { recordingId: session.id, state: 'activity_countdown', seconds: remaining,
          message: `No incoming meeting media. Saving recording in ${remaining} seconds…` });
        session.lossSeconds = remaining;
        if (!remaining) { finalizeRecording(session); return; }
      }
      session.activityTimer = setTimeout(tick, 1000);
    };
    tick();
  }

  function waitForFinalization(promise, session, timeoutMs, reason) {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        session.incomplete = true;
        postOut('WARN', reason + '; committed chunks remain recoverable.');
        resolve(false);
      }, timeoutMs);
      Promise.resolve(promise).then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); session.incomplete = true; resolve(false); });
    });
  }

  window.addEventListener('beforeunload', event => {
    if (!activeRecordingSession) return;
    event.preventDefault();
    event.returnValue = '';
  });
  window.addEventListener('pagehide', event => {
    if (!event.persisted && activeRecordingSession) finalizeRecording(activeRecordingSession);
  });

  function recordingAudioTracks() {
    return activeRecordingSession?.outputs || customAudioTracks;
  }

  function closeRecordingGates() {
    if (!audioCtx) return;
    trackGains.forEach(node => {
      try { node.gain.setTargetAtTime(0, audioCtx.currentTime, 0.05); } catch (_) {}
    });
  }

  function releaseSessionCapture(session) {
    session.kickNodes.forEach(node => { try { node.disconnect(); } catch (_) {} });
    session.kickNodes.length = 0;
    if (session.canvasStream) {
      session.canvasStream.getTracks().forEach(track => { try { track.stop(); } catch (_) {} });
      session.canvasStream = null;
    }
    session.canvas = null;
    session.context = null;
    if (activeRecordingSession === session) {
      recordingCanvasStream = null;
      canvasElement = null;
      canvasCtx = null;
    }
  }

  function cleanupRecordingResources(session = activeRecordingSession) {
    if (!session || session.disposed) return;
    session.disposed = true;
    stopParticipantIdentityRefresh(session);
    clearTimeout(session.activityTimer);
    session.activityTimer = null;
    session.recorders.forEach(entry => {
      entry.recorder.ondataavailable = null;
      entry.recorder.onerror = null;
      entry.recorder.onstop = null;
    });
    releaseSessionCapture(session);
    // A retired callback must never act on a later session's projection.
    if (activeRecordingSession === session) {
      stopCompositorLoop();
      closeRecordingGates();
      isRecording = false;
      removeLocalMicTrack();
      currentLocalMicTrack = null;
      mediaRecorder = null;
      secondaryRecorders.clear();
      recordingCanvasStream = null;
      canvasElement = null;
      canvasCtx = null;
      activeRecordingSession = null;
      // Preparing the next configuration is independent of completion of this
      // saved session. Allocation failure must not suppress its download catalog.
      try {
        reconcileCustomTrackNodes();
        rebuildAudioGraph();
      } catch (err) {
        postOut('WARN', `Next recording audio graph setup failed: ${err.message}`);
      }
      clearParticipantIdentities();
    }
  }

  function persistRecordingChunk(session, entry, blob) {
    if (!blob || blob.size === 0 || session.disposed) return;
    const write = writeChunkToDB(entry.recordingId, blob, session).then(() => {
      entry.chunksSaved++;
      entry.bytesSaved += blob.size;
      if (entry === session.main && activeRecordingSession === session && !session.disposed) {
        chunksSaved = entry.chunksSaved;
        bytesSaved = entry.bytesSaved;
        postOut('CHUNK_SAVED', {
          recordingId: session.id,
          count: entry.chunksSaved,
          totalMB: (entry.bytesSaved / 1_048_576).toFixed(2),
        });
      }
    }).catch(err => {
      session.writeFailed = true;
      if (!session.disposed) postOut('ERROR', `Chunk save failed (${entry.recordingId}): ${err?.message || err}`);
    });
    session.writes.add(write);
    write.then(() => session.writes.delete(write));
  }

  function bindSessionRecorder(session, recorder, output, mimeType, main = false) {
    let resolveStopped;
    const entry = {
      recorder, trackId: output.id, name: output.name, mimeType,
      recordingId: main ? session.id : `${session.id}__t${output.id}`,
      chunksSaved: 0, bytesSaved: 0, started: false, stopped: false,
      stoppedPromise: new Promise(resolve => { resolveStopped = resolve; }),
    };
    entry.markStopped = () => {
      if (entry.stopped) return;
      entry.stopped = true;
      resolveStopped();
    };
    session.recorders.push(entry);
    recorder.ondataavailable = event => persistRecordingChunk(session, entry, event.data);
    recorder.onstop = () => {
      entry.markStopped();
      if (main) finalizeRecording(session);
    };
    recorder.onerror = event => {
      postOut('ERROR', `Recorder ${entry.recordingId} error: ${event.error?.message || 'unknown'}`);
      // A recorder error emits final data/stop; preserve handlers until that drain.
      finalizeRecording(session);
    };
    return entry;
  }

  function stopSessionRecorder(entry) {
    if (!entry.started) { entry.markStopped(); return; }
    if (entry.recorder.state !== 'inactive') {
      // requestData may throw independently of stop. Never let it skip stop.
      try { entry.recorder.requestData(); } catch (_) {}
      try { entry.recorder.stop(); } catch (err) {
        postOut('WARN', `Recorder stop failed (${entry.recordingId}): ${err.message}`);
        // Chrome can race an already-queued native stop; its final event still owns
        // completion. If it is genuinely still active, preserve its handle to retry.
        if (entry.recorder.state !== 'inactive') {
          try { entry.recorder.stop(); } catch (_) {}
        }
      }
    }
  }

  function finalizeRecording(session = activeRecordingSession) {
    if (!session) {
      postOut('RECORDING_IDLE', { reason: 'recorder-not-active' });
      return Promise.resolve();
    }
    if (session.finalization) return session.finalization;
    session.state = 'finalizing';
    session.stoppedAt = Date.now();
    stopParticipantIdentityRefresh(session);
    clearTimeout(session.activityTimer);
    session.activityTimer = null;
    if (activeRecordingSession === session) {
      isRecording = false;
      stopCompositorLoop();
      closeRecordingGates();
      removeLocalMicTrack();
      currentLocalMicTrack = null;
    }
    // Reserve the promise before stop(): test fixtures and native callbacks may
    // report onstop synchronously/reentrantly.
    let finish;
    session.finalization = new Promise(resolve => { finish = resolve; });
    session.recorders.forEach(stopSessionRecorder);
    (async () => {
      await waitForFinalization(Promise.all(session.recorders.map(entry => entry.stoppedPromise)), session, 5000, 'Final recorder callbacks timed out');
      // Native capture can retire once final media events arrive, even when
      // storage is slow. Keep session identity/handlers until accepted writes drain.
      releaseSessionCapture(session);
      await waitForFinalization((async () => { while (session.writes.size) await Promise.all(Array.from(session.writes)); })(), session, 10000, 'Recording storage flush timed out');
      const main = session.main;
      const data = {
        recordingId: session.id,
        mimeType: session.mimeType,
        totalChunks: main?.chunksSaved || 0,
        totalMB: ((main?.bytesSaved || 0) / 1_048_576).toFixed(2),
        writeFailed: session.writeFailed,
        incomplete: !!session.incomplete, stoppedAt: session.stoppedAt, startTime: session.startTime,
        secondaries: session.recorders.filter(entry => entry !== main && entry.started).map(entry => ({
          trackId: entry.trackId, name: entry.name, recordingId: entry.recordingId,
          mimeType: entry.mimeType, chunks: entry.chunksSaved,
          mb: (entry.bytesSaved / 1_048_576).toFixed(2),
        })),
      };
      cleanupRecordingResources(session);
      if (session.started) postOut('RECORDING_STOPPED', data);
      else postOut('RECORDING_IDLE', { reason: 'startup-cancelled-or-failed', recordingId: session.id });
      finish();
    })().catch(err => {
      postOut('ERROR', `Recording cleanup failed: ${err.message}`);
      cleanupRecordingResources(session);
      finish();
    });
    return session.finalization;
  }

  // ─── Recording Pipeline ────────────────────────────────────────────────────
  async function startRecording(recordingId = currentRecordId, captureWebcams = false) {
    if (activeRecordingSession) { postOut('WARN', 'Recording is starting, active or finalizing'); return; }
    if (!recordingId) { postOut('ERROR', 'No recordingId — start aborted'); return; }
    const session = {
      id: recordingId, state: 'starting', outputs: customAudioTracks.map(track => ({
        ...track, targets: Array.from(track.targets || []),
      })),
      captureWebcams, nextCameraScan: 0, cameraTiles: [],
      recorders: [], main: null, writes: new Set(), kickNodes: [],
      started: false, writeFailed: false, disposed: false,
      activityTimer: null, lossAt: null, lossSeconds: null, startTime: Date.now(),
    };
    // Synchronous reservation precedes allocation and the first await.
    activeRecordingSession = session;
    currentRecordId = session.id;
    try {
      clearParticipantIdentities(false);
      scanParticipantTiles(true);
      refreshScreenShareDetection(true);
      lockedWidth = 1920;
      lockedHeight = 1080;
      if (!forceNoScreenShare && screenShareTrack?.readyState === 'live') {
        const video = getVideoElementForScreenShare(screenShareTrack.id);
        if (video?.videoWidth > 0 && video.videoHeight > 0) {
          lockedWidth = video.videoWidth;
          lockedHeight = video.videoHeight;
        }
      }
      session.canvas = document.createElement('canvas');
      session.canvas.width = lockedWidth;
      session.canvas.height = lockedHeight;
      session.context = session.canvas.getContext('2d');
      if (!session.context) throw new Error('Canvas context unavailable');
      canvasElement = session.canvas;
      canvasCtx = session.context;
      session.mimeType = recordMimeType = getBestMime();
      chunksSaved = bytesSaved = 0;
      openIDB().catch(err => postOut('ERROR', `IDB pre-open failed: ${err.message}`));
      const { audioCtx: ctx, audioDestNode: destNode } = ensureAudioCtx();
      if (ctx.state === 'suspended') await ctx.resume();
      // STOP can dispose this startup while AudioContext.resume is pending.
      if (activeRecordingSession !== session || session.state !== 'starting') return;
      await warmParticipantIdentities(session);
      if (activeRecordingSession !== session || session.state !== 'starting') return;
      // A failed next-configuration preparation may have left source gains
      // disconnected. Accept startup only after every output is routed again.
      reconcileCustomTrackNodes();
      rebuildAudioGraph();
      session.outputs.forEach(track => {
        const nodes = ensureTrackNodes(track.id);
        nodes?.gateNode.gain.setTargetAtTime(isRecordingMuted ? 0 : 1, ctx.currentTime, 0.05);
      });
      if (ctx.state === 'running') {
        try {
          const oscillator = ctx.createOscillator();
          session.kickNodes.push(oscillator);
          const gain = ctx.createGain();
          session.kickNodes.push(gain);
          gain.gain.value = 0;
          oscillator.connect(gain);
          gain.connect(destNode);
          oscillator.onended = () => {
            try { oscillator.disconnect(); } catch (_) {}
            try { gain.disconnect(); } catch (_) {}
            session.kickNodes = session.kickNodes.filter(node => node !== oscillator && node !== gain);
            oscillator.onended = null;
          };
          oscillator.start();
          oscillator.stop(ctx.currentTime + 0.1);
        } catch (err) {
          session.kickNodes.forEach(node => { try { node.disconnect(); } catch (_) {} });
          session.kickNodes.length = 0;
          postOut('WARN', `AudioContext kickstart failed: ${err.message}`);
        }
      }
      session.canvasStream = session.canvas.captureStream(30);
      recordingCanvasStream = session.canvasStream;
      const videoTrack = session.canvasStream.getVideoTracks()[0];
      if (!videoTrack) throw new Error('Canvas captureStream returned no video tracks');
      const primary = session.outputs[0] || { id: 1, name: 'EVERYONE' };
      const primaryAudio = ensureTrackNodes(primary.id)?.destNode.stream.getAudioTracks() || [];
      const stream = new MediaStream([videoTrack, ...primaryAudio.slice(0, 1)]);
      mediaRecorder = new MediaRecorder(stream, {
        mimeType: session.mimeType, videoBitsPerSecond: 3_000_000, audioBitsPerSecond: 128_000,
      });
      session.main = bindSessionRecorder(session, mediaRecorder, primary, session.mimeType, true);
      const audioMime = MediaRecorder.isTypeSupported(AUDIO_ONLY_MIME) ? AUDIO_ONLY_MIME : 'audio/webm';
      session.outputs.slice(1).forEach(track => {
        let entry;
        try {
          const audioTracks = ensureTrackNodes(track.id)?.destNode.stream.getAudioTracks() || [];
          if (!audioTracks.length) return;
          const recorder = new MediaRecorder(new MediaStream([audioTracks[0]]), {
            mimeType: audioMime, audioBitsPerSecond: 128_000,
          });
          entry = bindSessionRecorder(session, recorder, track, audioMime);
          secondaryRecorders.set(track.id, entry);
        } catch (err) {
          entry?.markStopped();
          postOut('ERROR', `Secondary recorder init failed (${track.id}): ${err.message}`);
        }
      });
      session.main.recorder.start(2000);
      session.main.started = true;
      session.started = true;
      session.recorders.filter(entry => entry !== session.main).forEach(entry => {
        try {
          entry.recorder.start(2000);
          entry.started = true;
        } catch (err) {
          entry.markStopped();
          postOut('ERROR', `Secondary recorder start failed (${entry.trackId}): ${err.message}`);
        }
      });
      session.state = 'recording';
      isRecording = true;
      updateLocalMicSource();
      startParticipantIdentityRefresh(session);
      startCompositorLoop(drawCompositorFrame);
      postOut('RECORDING_STARTED', {
        mimeType: session.mimeType, hasVideo: true, hasAudio: stream.getAudioTracks().length > 0,
        audioSources: audioSources.size, recordingId: session.id, startTime: session.startTime,
      });
      monitorMeetingMedia(session);
    } catch (err) {
      postOut('ERROR', `Recording startup failed: ${err.message}`);
      await finalizeRecording(session);
    }
  }

  function stopRecording() {
    return finalizeRecording();
  }

  function pauseRecording() {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      mediaRecorder.pause();
      secondaryRecorders.forEach(entry => {
        try { if (entry.recorder.state === 'recording') entry.recorder.pause(); } catch (_) {}
      });
      stopCompositorLoop();
      updateLocalMicSource();
      postOut('RECORDING_PAUSED');
      console.log('[MeetRecorder] Recording paused');
    }
  }

  function resumeRecording() {
    if (mediaRecorder && mediaRecorder.state === 'paused') {
      mediaRecorder.resume();
      secondaryRecorders.forEach(entry => {
        try { if (entry.recorder.state === 'paused') entry.recorder.resume(); } catch (_) {}
      });
      startCompositorLoop(drawCompositorFrame);
      postOut('RECORDING_RESUMED');
      console.log('[MeetRecorder] Recording resumed');
    }
  }

  // ─── Messaging ────────────────────────────────────────────────────────────
  function postOut(event, data) {
    window.postMessage({ source: MSG_SOURCE_OUT, type: 'EVENT', event, data }, '*');
  }

  window.addEventListener('message', (e) => {
    if (!e.data || e.data.source !== MSG_SOURCE_CMD) return;
    const { cmd, recordingId, bgUrl } = e.data;

    switch (cmd) {
      case 'INIT':
        currentBgUrl = bgUrl || '';
        if (currentBgUrl && bgImg.src !== currentBgUrl) {
          bgLoaded = false;
          bgImg.src = currentBgUrl;
          console.log('[MeetRecorder] Pre-loading cozy background from INIT command');
        }
        break;
      case 'START':
        if (bgUrl && bgImg.src !== bgUrl) {
          bgLoaded = false;
          bgImg.src = bgUrl;
          console.log('[MeetRecorder] Loading cozy background from START command');
        }
        startRecording(recordingId || `rec_${Date.now()}`, e.data.captureWebcams === true);
        break;
      case 'STOP':
        stopRecording();
        break;
      case 'PAUSE':
        pauseRecording();
        break;
      case 'RESUME':
        resumeRecording();
        break;
      case 'RESCAN_MEDIA':
        rescanExistingMediaElements();
        break;
      case 'SET_RECORD_MY_MIC':
        setRecordMyMic(!!e.data.enabled);
        break;
      case 'SET_MUTE':
        setMuteAllMics(!!e.data.mute);
        break;
      case 'SET_RECORD_CHOSEN_ONLY':
        recordChosenOnly = !!e.data.enabled;
        rebuildAudioGraph();
        console.log(`[MeetRecorder] recordChosenOnly set to: ${recordChosenOnly}`);
        break;
      case 'SET_CHOSEN_SPEAKERS':
        chosenSpeakers = e.data.list || [];
        rebuildAudioGraph();
        console.log('[MeetRecorder] chosenSpeakers set to:', chosenSpeakers);
        break;
      case 'FORCE_NO_SCREEN_SHARE':
        forceNoScreenShare = !!e.data.enabled;
        if (forceNoScreenShare) {
          postOut('INFO', 'Screenshare ignored — showing background');
        } else {
          // Forced-off probes may have been retired while receivers stayed live.
          // Recreate them explicitly; addVideoTrack intentionally deduplicates.
          allVideoTracks.forEach(track => {
            if (track.readyState === 'live') probeVideoTrack(track);
          });
          refreshScreenShareDetection(true);
          postOut('INFO', 'Screenshare detection re-enabled');
        }
        console.log(`[MeetRecorder] forceNoScreenShare set to: ${forceNoScreenShare}`);
        break;
      case 'SET_AUDIO_TRACKS':
        customAudioTracks = e.data.list || [];
        if (activeRecordingSession) postOut('INFO', 'Audio output configuration will apply to the next recording');
        reconcileCustomTrackNodes();
        rebuildAudioGraph();
        console.log('[MeetRecorder] customAudioTracks set to:', customAudioTracks);
        break;
      case 'SET_VIP_LIST':
        vipList = e.data.list || [];
        rebuildAudioGraph();
        console.log('[MeetRecorder] vipList set to:', vipList);
        break;
      case 'SET_VIPS_ENABLED':
        vipsEnabled = !!e.data.enabled;
        rebuildAudioGraph();
        console.log('[MeetRecorder] vipsEnabled set to:', vipsEnabled);
        break;
      case 'STATUS': {
        rescanExistingMediaElements();
        // Audio routing uses display names. Fill missing photos from other
        // sources without attaching a known namesake's photo to that entry.
        const participants = new Map();
        function addParticipant(info) {
          if (!info?.name) return;
          const { name, participantId, avatarUrl } = info;
          const photo = originalAvatarUrls.get(avatarUrl) || avatarUrl || null;
          const existing = participants.get(name);
          if (!existing) {
            participants.set(name, { name, participantId, avatarUrl: photo });
          } else if (!existing.avatarUrl && photo &&
              (!existing.participantId || !participantId || existing.participantId === participantId)) {
            existing.avatarUrl = photo;
          }
        }
        audioTracks.forEach((track, trackId) => addParticipant(getParticipantForTrack(trackId)));
        
        // Keep the picker's observations keyed by participant ID so a later
        // recording can use them even after Meet closes or virtualizes the roster.
        getMeetTiles().forEach(info => addParticipant(rememberParticipant(info)));
        readPeoplePanel().forEach(info => addParticipant(rememberParticipant(info)));

        if (isRecording && participantRoutingDirty) rebuildAudioGraph();
        postOut('STATUS_RESPONSE', {
          isRecording,
          isPaused: mediaRecorder ? mediaRecorder.state === 'paused' : false,
          hasScreenShare: !!screenShareTrack,
          videoTracks:    allVideoTracks.length,
          audioSources:   audioSources.size,
          mimeType:       recordMimeType,
          videoSizes:     allVideoTracks.map(t => ({
            id: t.id,
            w:  videoProbes.get(t.id)?.videoWidth  ?? 0,
            h:  videoProbes.get(t.id)?.videoHeight ?? 0,
          })),
          participants: Array.from(participants.values(), ({ name, avatarUrl }) => ({ name, avatarUrl })),
          recordRemoteMics,
          recordMyMic,
          isRecordingMuted,
          forceNoScreenShare,
          recordChosenOnly,
          chosenSpeakers,
          vipsEnabled,
          vipList,
          customAudioTracks
        });
        break;
      }
      default:
        break;
    }
  });

  const resumeAudio = () => {
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().then(() => {
        console.log('[MeetRecorder] AudioContext resumed successfully');
        postOut('INFO', 'AudioContext resumed successfully via page gesture');
      }).catch(err => {
        console.warn('[MeetRecorder] AudioContext resume failed:', err);
        postOut('WARN', `AudioContext resume failed: ${err.message}`);
      });
    }
  };
  window.addEventListener('click', resumeAudio, { passive: true });
  window.addEventListener('mousedown', resumeAudio, { passive: true });
  window.addEventListener('keydown', resumeAudio, { passive: true });
  window.addEventListener('touchstart', resumeAudio, { passive: true });

  // ─── Debug helper — call __meetRecDumpDOM() in the Meet tab's DevTools to
  // print everything we can scrape about participants. Paste the output back to me.
  window.__meetRecDumpDOM = function() {
    const out = {
      url: location.href,
      selfNameAttrs: [],
      participantTiles: [],
      googleAccountButtons: [],
      videos: [],
      googleUserImgs: [],
      audioTracksKnown: [],
    };

    document.querySelectorAll('[data-self-name]').forEach(el => {
      out.selfNameAttrs.push({
        tag: el.tagName,
        attr: el.getAttribute('data-self-name'),
        text: (el.textContent || '').trim().slice(0, 80),
        parentTag: el.parentElement?.tagName,
      });
    });

    document.querySelectorAll('[data-participant-id]').forEach(el => {
      const img = el.querySelector('img');
      out.participantTiles.push({
        id: el.getAttribute('data-participant-id'),
        aria: el.getAttribute('aria-label'),
        textSample: (el.textContent || '').trim().slice(0, 120),
        imgSrc: img ? img.src : null,
        hasVideo: !!el.querySelector('video'),
      });
    });

    document.querySelectorAll('[aria-label*="Google Account"], a[aria-label*="Account"], button[aria-label*="Account"]').forEach(el => {
      out.googleAccountButtons.push({
        tag: el.tagName,
        aria: el.getAttribute('aria-label'),
        title: el.title,
        imgSrc: el.querySelector('img')?.src,
      });
    });

    document.querySelectorAll('video').forEach(vid => {
      const stream = vid.srcObject;
      out.videos.push({
        streamId: stream?.id,
        videoTracks: stream ? stream.getVideoTracks().map(t => ({ id: t.id, label: t.label })) : [],
        audioTracks: stream ? stream.getAudioTracks().map(t => ({ id: t.id, label: t.label })) : [],
        w: vid.videoWidth,
        h: vid.videoHeight,
        closestParticipantId: vid.closest('[data-participant-id]')?.getAttribute('data-participant-id'),
        parentChainText: (function() {
          let p = vid.parentElement, chain = [];
          for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
            chain.push({
              tag: p.tagName,
              cls: (p.className || '').toString().slice(0, 60),
              dataAttrs: Array.from(p.attributes).filter(a => a.name.startsWith('data-')).map(a => `${a.name}=${a.value}`).join(','),
              textSample: (p.textContent || '').trim().slice(0, 80),
            });
          }
          return chain;
        })(),
      });
    });

    document.querySelectorAll('img[src*="googleusercontent"]').forEach(img => {
      out.googleUserImgs.push({
        src: img.src.slice(0, 200),
        alt: img.alt,
        parentTag: img.parentElement?.tagName,
        closestParticipantId: img.closest('[data-participant-id]')?.getAttribute('data-participant-id'),
        closestAria: img.closest('[aria-label]')?.getAttribute('aria-label'),
      });
    });

    audioSources.forEach((_, trackId) => {
      out.audioTracksKnown.push({
        trackId,
        streamId: trackStreamMap.get(trackId),
        cachedName: audioTrackToParticipant.get(trackId)?.name,
        level: audioLevels.get(trackId),
      });
    });

    console.log('[MeetRecorder DEBUG DUMP]', JSON.stringify(out, null, 2));
    return out;
  };

  postOut('INJECTED', { version: '1.7.2' });
  console.log('[MeetRecorder] injected.js v1.7.2 active — tile-based participant resolver tuned to current Meet DOM (data-participant-id + self markers + s200 avatars)');
})();
