import React, { useState, useEffect, useCallback } from 'react';
import { Device } from '@capacitor/device';
import { Camera, CameraSource, CameraResultType } from '@capacitor/camera';
import { parseConnectionUrl, loadSavedConnection, saveConnection, clearSavedConnection, loadSavedProjects, saveProjects } from './utils/connection';
import { addToQueue, listQueue, removeFromQueue, retryNow, runQueue, unblockAll } from './upload/queue';
import { createApiClient } from './api/client';
import { decodeQRFromImageSource } from './utils/qr';
import logoSewerAi from './assets/logo-sewer-ai.svg';
import LoadingScreen from './components/LoadingScreen';
import PermissionPrompt from './components/PermissionPrompt';
import ScannerOverlay from './components/ScannerOverlay';

const HEARTBEAT_MS = 2 * 60 * 1000;
const CAMERA_LOG = '[Sewer Agent Ai Device Camera]';
function cameraLog(msg, data) {
  console.log(CAMERA_LOG, msg, data !== undefined ? data : '');
}
function cameraLogError(msg, err) {
  console.error(CAMERA_LOG, msg, err);
}

function isPermissionError(e) {
  if (!e) return false;
  const m = (e.message || e.name || '').toLowerCase();
  return m.includes('permission') || m.includes('denied') || m.includes('not allowed') || m.includes('notallowed');
}

async function getDeviceInfo() {
  const info = { model: '', manufacturer: '', serialNumber: '', platform: '', osVersion: '' };
  try {
    const dev = await Device.getInfo();
    info.model = dev.model || dev.name || '';
    info.manufacturer = dev.manufacturer || '';
    info.serialNumber = dev.serialNumber || dev.identifier || '';
    info.platform = dev.platform || '';
    info.osVersion = dev.osVersion || '';
  } catch (e) {
    const ua = navigator.userAgent || '';
    info.model = ua.match(/\(([^)]+)\)/)?.[1]?.split(';')?.[1]?.trim() || 'Unknown';
    info.manufacturer = 'Unknown';
  }
  return info;
}

async function getBattery() {
  try {
    if (navigator.getBattery) {
      const b = await navigator.getBattery();
      return Math.round((b.level ?? 0) * 100);
    }
  } catch (_) {}
  return undefined;
}

function getSignal() {
  try {
    const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (c) return c.effectiveType || c.type || (c.downlink != null ? `~${c.downlink}Mbps` : null) || 'unknown';
  } catch (_) {}
  return 'unknown';
}

export default function App() {
  const [loadingVisible, setLoadingVisible] = useState(true);
  const [permissionVisible, setPermissionVisible] = useState(false);
  // A device connected before reopens on the device-info step.
  const [connection, setConnection] = useState(loadSavedConnection);
  const [currentStep, setCurrentStep] = useState(() => (connection ? 1 : 0));
  const [scannerOpen, setScannerOpen] = useState(false);

  const [urlInput, setUrlInput] = useState('');
  const [deviceIdInput, setDeviceIdInput] = useState('');
  const [secretInput, setSecretInput] = useState('');
  const [apiBaseInput, setApiBaseInput] = useState(import.meta.env.VITE_DEFAULT_API_BASE || '');
  const [advOpen, setAdvOpen] = useState(false);

  const [connectStatus, setConnectStatus] = useState({ type: '', message: '' });
  const [devicePreview, setDevicePreview] = useState({ model: '…', mfr: '…', battery: '…', signal: '…', serial: '…' });
  const [sendStatus, setSendStatus] = useState({ type: '', message: '' });
  const [queue, setQueue] = useState([]);
  const [activeUpload, setActiveUpload] = useState(null); // { id, pct } while a queued video uploads
  const [uploadStatus, setUploadStatus] = useState({ type: '', message: '' });
  const [sending, setSending] = useState(false);

  const [projectIdInput, setProjectIdInput] = useState('');
  // Projects assigned to this device's operator, fetched after the device
  // is connected. Empty until the connection is live; UI falls back to a
  // free-text input if the fetch yields nothing.
  const [projects, setProjects] = useState([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  // at = last successful check-in (kept through failures, so the pill can say
  // how long the tablet has been out of reach).
  const [checkIn, setCheckIn] = useState({ at: null, ok: false, rejected: false });
  const online = !!connection && checkIn.ok && !checkIn.rejected;
  const videoFileRef = React.useRef(null);
  const canvasRef = React.useRef(null);

  const getConnectionFromInputs = useCallback(() => {
    if (urlInput.trim()) {
      const p = parseConnectionUrl(urlInput.trim());
      if (p) return p;
    }
    // A developer's LAN address used to fill in a missing server, which no
    // field tablet can reach; now the server address must be given.
    if (deviceIdInput.trim() && secretInput.trim() && (apiBaseInput.trim() || import.meta.env.VITE_DEFAULT_API_BASE)) {
      return {
        deviceId: deviceIdInput.trim(),
        secret: secretInput.trim(),
        apiBase: apiBaseInput.trim() || import.meta.env.VITE_DEFAULT_API_BASE,
      };
    }
    return null;
  }, [urlInput, deviceIdInput, secretInput, apiBaseInput]);

  const conn = connection || getConnectionFromInputs();

  useEffect(() => {
    const t = setTimeout(() => setLoadingVisible(false), 600);
    return () => clearTimeout(t);
  }, []);

  // Fetch operator's assigned projects when the upload step opens with a
  // live connection. Operator-side feedback from May 8: typing a UUID into
  // a tablet keyboard mid-job is brutal — a picker fixes this. Empty
  // projects[] silently falls back to the free-text input so the screen
  // never blocks on a network hiccup.
  useEffect(() => {
    if (currentStep !== 2 || !conn) return;
    let cancelled = false;
    setProjectsLoading(true);
    (async () => {
      try {
        const api = createApiClient(conn);
        const list = await api.getProjects();
        if (cancelled) return;
        // Underground the request fails; keep showing the last list we had.
        if (Array.isArray(list) && list.length) {
          setProjects(list);
          saveProjects(list);
        } else {
          setProjects(loadSavedProjects());
        }
      } catch {
        if (!cancelled) setProjects(loadSavedProjects());
      } finally {
        if (!cancelled) setProjectsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentStep, conn]);

  useEffect(() => {
    if (window.Capacitor?.Plugins?.App?.getLaunchUrl) {
      window.Capacitor.Plugins.App.getLaunchUrl()
        .then((r) => {
          if (r?.value) {
            setUrlInput(r.value);
            const p = parseConnectionUrl(r.value);
            if (p) {
              setConnection(p);
              setCurrentStep(1);
            }
          }
        })
        .catch(() => {});
    }
  }, []);

  // addListener resolves to the handle that removes it. The old cleanup
  // called .remove on the callback instead, so every step change stacked
  // another listener and one press of Back could jump several steps or
  // close the app.
  useEffect(() => {
    const AppPlugin = window.Capacitor?.Plugins?.App;
    if (!AppPlugin) return;
    const handle = AppPlugin.addListener('backButton', () => {
      if (scannerOpen) {
        setScannerOpen(false);
        return;
      }
      if (currentStep > 0) setCurrentStep((s) => s - 1);
      else AppPlugin.exitApp();
    });
    return () => {
      Promise.resolve(handle).then((h) => h?.remove?.());
    };
  }, [scannerOpen, currentStep]);

  useEffect(() => {
    if (connection) saveConnection(connection);
  }, [connection]);

  // Upload queue: refreshed from storage; tried on connect, every 30 s, when
  // the network returns, and after a good check-in. A new connection (a new
  // QR) releases videos held back by a refused secret.
  const refreshQueue = useCallback(() => listQueue().then(setQueue).catch(() => {}), []);
  // now = the connection just came back (or the server answered a check-in):
  // try waiting videos straight away instead of sitting out their backoff.
  const kickQueue = useCallback((now = false) => {
    if (!connection) return;
    runQueue(createApiClient(connection), {
      onProgress: (id, pct) => setActiveUpload(pct == null ? null : { id, pct }),
      onChange: refreshQueue,
      now: now === true,
    }).finally(refreshQueue);
  }, [connection, refreshQueue]);
  const kickQueueNow = useCallback(() => kickQueue(true), [kickQueue]);

  useEffect(() => {
    refreshQueue();
    if (!connection) return;
    unblockAll().then(kickQueueNow);
    const timer = setInterval(kickQueue, 30_000);
    window.addEventListener('online', kickQueueNow);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', kickQueueNow);
    };
  }, [connection, kickQueue, kickQueueNow, refreshQueue]);

  // Check in every 2 minutes while the app is open and connected, so the
  // device shows as online in Concertina; the server marks it offline after
  // 10 quiet minutes. Paused while the app is in the background.
  useEffect(() => {
    if (!connection) return;
    const api = createApiClient(connection);
    let timer = null;
    const beat = async () => {
      try {
        const [battery, waiting] = await Promise.all([getBattery(), listQueue().catch(() => [])]);
        // The office sees how many videos are stuck on this tablet.
        await api.ingest({ battery: battery ?? undefined, signal: getSignal() || undefined, status: 'active', pendingUploads: waiting.length });
        setCheckIn({ at: Date.now(), ok: true, rejected: false });
        kickQueueNow();
      } catch (e) {
        setCheckIn((prev) => ({ at: prev.at, ok: false, rejected: e.status === 401 || e.status === 404 }));
      }
    };
    const start = () => {
      if (timer) return;
      beat();
      timer = setInterval(beat, HEARTBEAT_MS);
    };
    const stop = () => {
      clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => (document.visibilityState === 'hidden' ? stop() : start());
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    const appState = window.Capacitor?.Plugins?.App?.addListener?.('appStateChange', ({ isActive }) => (isActive ? start() : stop()));
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      Promise.resolve(appState).then((h) => h?.remove?.());
    };
  }, [connection, kickQueueNow]);

  const handleDisconnect = () => {
    clearSavedConnection();
    saveProjects([]);
    setCheckIn({ at: null, ok: false, rejected: false });
    setConnection(null);
    setUrlInput('');
    setDeviceIdInput('');
    setSecretInput('');
    setSendStatus({ type: '', message: '' });
    setUploadStatus({ type: '', message: '' });
    setProjects([]);
    setCurrentStep(0);
  };

  const handleScanSuccess = useCallback(
    (urlString) => {
      setUrlInput(urlString);
      const p = parseConnectionUrl(urlString);
      if (p) {
        setConnection(p);
        setConnectStatus({ type: '', message: '' });
        setCurrentStep(1);
      } else {
        setConnectStatus({ type: 'error', message: 'QR did not contain a valid Sewer AI connection URL.' });
      }
      setScannerOpen(false);
    },
    []
  );

  const handleValidateAndNext = () => {
    const c = getConnectionFromInputs();
    if (!c) {
      setConnectStatus({ type: 'error', message: 'Enter a connection URL or both Device ID and Secret.' });
      return;
    }
    setConnection(c);
    setConnectStatus({ type: '', message: '' });
    setCurrentStep(1);
  };

  const loadDevicePreview = useCallback(async () => {
    setDevicePreview({ model: '…', mfr: '…', battery: '…', signal: '…', serial: '…' });
    const [info, battery] = await Promise.all([getDeviceInfo(), getBattery()]);
    const signal = getSignal();
    setDevicePreview({
      model: info.model || 'Unknown',
      mfr: info.manufacturer || 'Unknown',
      battery: battery != null ? `${battery}%` : 'N/A',
      signal: signal || 'Unknown',
      serial: info.serialNumber || 'N/A',
    });
  }, []);

  useEffect(() => {
    if (currentStep === 1) loadDevicePreview();
  }, [currentStep, loadDevicePreview]);

  const handleSendDeviceInfo = async () => {
    if (!conn) {
      setSendStatus({ type: 'error', message: 'Not connected. Go back and connect first.' });
      return;
    }
    setSending(true);
    setSendStatus({ type: 'loading', message: 'Reading device info and sending…' });
    try {
      const [deviceInfo, battery] = await Promise.all([getDeviceInfo(), getBattery()]);
      const signal = getSignal();
      const api = createApiClient(conn);
      const data = await api.ingest({
        battery: battery ?? undefined,
        signal: signal || undefined,
        status: 'active',
        serialNumber: deviceInfo.serialNumber || undefined,
        model: deviceInfo.model || undefined,
        manufacturer: deviceInfo.manufacturer || undefined,
        platform: deviceInfo.platform || undefined,
        osVersion: deviceInfo.osVersion || undefined,
      });
      if (data.success) {
        setSendStatus({ type: 'success', message: 'Device info sent! You can upload a video in the next step.' });
        setTimeout(() => setCurrentStep(2), 1800);
      } else {
        setSendStatus({ type: 'error', message: data.message || data.error || 'Request failed.' });
      }
    } catch (e) {
      setSendStatus({ type: 'error', message: 'Network error: ' + (e.message || 'Ensure device can reach Sewer AI.') });
    } finally {
      setSending(false);
    }
  };

  const handleTakePhotoQR = async () => {
    setConnectStatus({ type: 'loading', message: 'Opening camera…' });
    try {
      const photo = await Camera.getPhoto({
        source: CameraSource.CAMERA,
        quality: 90,
        allowEditing: false,
        resultType: CameraResultType.DataUrl,
      });
      const dataUrl = photo.dataUrl || (photo.base64String ? 'data:image/jpeg;base64,' + photo.base64String : null) || photo.webPath || photo.path;
      if (!dataUrl) {
        setConnectStatus({ type: 'error', message: 'Could not get photo. Try again.' });
        return;
      }
      setConnectStatus({ type: 'loading', message: 'Reading QR code…' });
      const qrText = await decodeQRFromImageSource(dataUrl, canvasRef);
      if (qrText && (qrText.includes('deviceId=') || qrText.includes('device-connect'))) {
        handleScanSuccess(qrText.trim());
      } else {
        setConnectStatus({ type: 'error', message: 'No Sewer AI QR found in the photo.' });
      }
    } catch (e) {
      if ((e.message || '').toLowerCase().includes('cancel')) {
        setConnectStatus({ type: '', message: '' });
      } else {
        setConnectStatus({ type: 'error', message: 'Camera error: ' + (e.message || 'Allow camera in settings.') });
        if (isPermissionError(e)) setPermissionVisible(true);
      }
    }
  };

  // The video joins the queue (kept on the tablet) and uploads as soon as
  // there is signal; with no signal it waits instead of failing.
  const handleUploadVideo = async () => {
    if (!conn) {
      setUploadStatus({ type: 'error', message: 'Connect the device first (Step 1).' });
      return;
    }
    const file = videoFileRef.current?.files?.[0];
    if (!file) {
      setUploadStatus({ type: 'error', message: 'Please choose a video file first.' });
      return;
    }
    try {
      await addToQueue({ file, projectId: projectIdInput.trim() || null });
      if (videoFileRef.current) videoFileRef.current.value = '';
      setUploadStatus({ type: 'success', message: 'Added to the upload queue. It uploads by itself, even after signal drops.' });
      await refreshQueue();
      kickQueue();
    } catch (e) {
      setUploadStatus({ type: 'error', message: 'Could not save the video on this tablet: ' + (e.message || 'storage unavailable') });
    }
  };

  const queueLine = (item) => {
    if (activeUpload?.id === item.id) return `Uploading ${activeUpload.pct}%`;
    if (item.state === 'blocked' || item.state === 'failed') return item.error;
    if (item.nextAt > Date.now()) {
      const mins = Math.max(1, Math.round((item.nextAt - Date.now()) / 60_000));
      return `No connection — trying again in ${mins} min`;
    }
    return 'Waiting to upload';
  };

  const openAppSettings = () => {
    try {
      const pkg = 'ai.concertina.device';
      const intentUrl = 'intent:#Intent;action=android.settings.APPLICATION_DETAILS_SETTINGS;package=' + pkg + ';end';
      if (window.Capacitor?.Plugins?.App?.openUrl) {
        window.Capacitor.Plugins.App.openUrl({ url: intentUrl }).catch(() => {});
      }
    } catch (_) {}
    setPermissionVisible(false);
  };

  return (
    <>
      <LoadingScreen visible={loadingVisible} />
      <PermissionPrompt
        visible={permissionVisible}
        onOpenSettings={openAppSettings}
        onDismiss={() => setPermissionVisible(false)}
      />
      <ScannerOverlay
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanSuccess={handleScanSuccess}
        onPermissionDenied={() => setPermissionVisible(true)}
      />

      <div className="min-h-screen bg-white pb-10 max-w-[480px] mx-auto">
        <header className="flex items-center gap-3 px-5 pb-6 pt-[calc(1.25rem+env(safe-area-inset-top))]">
          <img src={logoSewerAi} alt="Sewer AI" className="h-9 w-auto max-w-[140px] object-contain" />
          <div>
            <h1 className="text-lg font-bold text-gray-900">{import.meta.env.VITE_APP_TITLE || 'Sewer Agent Ai App Device Registration'}</h1>
            <p className="text-xs text-gray-500">Connect & sync your inspection device</p>
          </div>
        </header>

        <div className="mx-5 mb-5 flex items-center gap-2 rounded-full border border-gray-200 bg-gray-50 px-4 py-2.5 text-sm text-gray-600">
          <span
            className={`h-2 w-2 rounded-full ${
              checkIn.rejected ? 'bg-red-500' : conn ? 'bg-green-500' : 'bg-gray-400'
            } ${online ? 'animate-pulse' : ''}`}
          />
          {checkIn.rejected
            ? 'Secret no longer valid — scan the new QR'
            : online
              ? 'Online'
              : connection && checkIn.at
                ? `Offline — last check-in ${new Date(checkIn.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                : conn ? 'Connected' : 'Not connected'}
          {conn && <span className="ml-auto truncate text-xs text-gray-500">{conn.deviceId.slice(-8)}…</span>}
          {connection && (
            <button type="button" onClick={handleDisconnect} className="shrink-0 text-xs font-semibold text-red-600">
              Disconnect
            </button>
          )}
        </div>

        <div className="mx-5 mb-5 flex rounded-xl bg-gray-100 p-1">
          {[0, 1, 2].map((step) => (
            <button
              key={step}
              type="button"
              onClick={() => setCurrentStep(step)}
              className={`flex-1 rounded-lg py-2 text-center text-xs font-semibold ${
                currentStep === step
                  ? 'bg-indigo-600 text-white'
                  : step < currentStep
                  ? 'text-green-600'
                  : 'text-gray-500'
              }`}
            >
              {step + 1}. {step === 0 ? 'Connect' : step === 1 ? 'Send Info' : 'Upload'}
            </button>
          ))}
        </div>

        <main className="px-5 space-y-4">
          {currentStep === 0 && (
            <>
              <section className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
                <h2 className="mb-3 flex items-center gap-2 font-bold text-gray-900">
                  <span className="rounded-lg bg-indigo-100 p-2 text-base">📷</span>
                  Scan Connection QR
                </h2>
                <p className="mb-4 text-xs text-gray-500">Fastest way — scan the QR from Sewer AI Admin</p>
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => setScannerOpen(true)}
                    className="flex items-center justify-center gap-2 rounded-xl bg-indigo-600 py-4 font-semibold text-white shadow-md hover:bg-indigo-700"
                  >
                    🔍 Open Live Scanner
                  </button>
                  <button
                    type="button"
                    onClick={handleTakePhotoQR}
                    className="flex items-center justify-center gap-2 rounded-xl border-2 border-indigo-500 py-3 font-semibold text-indigo-600 hover:bg-indigo-50"
                  >
                    📸 Take Photo of QR
                  </button>
                </div>
              </section>
              <section className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
                <h2 className="mb-3 flex items-center gap-2 font-bold text-gray-900">
                  <span className="rounded-lg bg-blue-100 p-2 text-base">🔗</span>
                  Manual Connection
                </h2>
                <div className="space-y-3">
                  <div>
                    <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-gray-500">Connection URL</label>
                    <input
                      type="text"
                      value={urlInput}
                      onChange={(e) => setUrlInput(e.target.value)}
                      placeholder="https://…/device-connect?deviceId=…&secret=…"
                      className="w-full rounded-xl border border-gray-200 bg-gray-50 py-3 pl-10 pr-3 text-sm text-gray-900 placeholder-gray-400 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200"
                    />
                  </div>
                  <div className="flex items-center gap-2 text-xs text-gray-500">
                    <span className="h-px flex-1 bg-gray-200" />
                    or enter manually
                    <span className="h-px flex-1 bg-gray-200" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-gray-500">Device ID</label>
                    <input
                      type="text"
                      value={deviceIdInput}
                      onChange={(e) => setDeviceIdInput(e.target.value)}
                      placeholder="Device ID from Sewer AI Admin"
                      className="w-full rounded-xl border border-gray-200 bg-gray-50 py-3 pl-10 pr-3 text-sm text-gray-900 placeholder-gray-400"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-gray-500">Device Secret</label>
                    <input
                      type="text"
                      value={secretInput}
                      onChange={(e) => setSecretInput(e.target.value)}
                      placeholder="Secret key"
                      className="w-full rounded-xl border border-gray-200 bg-gray-50 py-3 pl-10 pr-3 text-sm text-gray-900 placeholder-gray-400"
                    />
                  </div>
                  <button type="button" onClick={() => setAdvOpen((o) => !o)} className="text-xs font-semibold text-gray-500">
                    ⚙️ Advanced settings {advOpen ? '▲' : '▼'}
                  </button>
                  {advOpen && (
                    <div>
                      <label className="mb-1 block text-xs font-semibold uppercase text-gray-500">API Base URL (optional)</label>
                      <input
                        type="text"
                        value={apiBaseInput}
                        onChange={(e) => setApiBaseInput(e.target.value)}
                        placeholder="http://192.168.1.1:5000"
                        className="w-full rounded-xl border border-gray-200 bg-gray-50 py-2 pl-3 text-sm"
                      />
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={handleValidateAndNext}
                    className="mt-2 w-full rounded-xl border border-gray-200 bg-gray-100 py-3 font-semibold text-gray-800 hover:bg-gray-200"
                  >
                    Continue →
                  </button>
                </div>
                {connectStatus.message && (
                  <div
                    className={`mt-3 rounded-xl border p-3 text-sm ${
                      connectStatus.type === 'error'
                        ? 'border-red-200 bg-red-50 text-red-700'
                        : connectStatus.type === 'loading'
                        ? 'border-indigo-200 bg-indigo-50 text-indigo-700'
                        : 'border-green-200 bg-green-50 text-green-700'
                    }`}
                  >
                    {connectStatus.type === 'loading' && <span className="mr-2 inline-block h-4 w-4 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />}
                    {connectStatus.message}
                  </div>
                )}
              </section>
            </>
          )}

          {currentStep === 1 && (
            <section className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
              <h2 className="mb-3 flex items-center gap-2 font-bold text-gray-900">
                <span className="rounded-lg bg-indigo-100 p-2 text-base">📱</span>
                Device Information
              </h2>
              <div className="mb-4 grid grid-cols-2 gap-2">
                {['model', 'mfr', 'battery', 'signal'].map((k) => (
                  <div key={k} className="rounded-xl border border-gray-200 bg-gray-50 p-2.5">
                    <div className="text-[10px] font-semibold uppercase text-gray-500">{k === 'mfr' ? 'Manufacturer' : k}</div>
                    <div className="truncate font-semibold text-gray-900">{devicePreview[k]}</div>
                  </div>
                ))}
                <div className="col-span-2 rounded-xl border border-gray-200 bg-gray-50 p-2.5">
                  <div className="text-[10px] font-semibold uppercase text-gray-500">Serial / ID</div>
                  <div className="truncate font-semibold text-gray-900">{devicePreview.serial}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={handleSendDeviceInfo}
                disabled={sending}
                className="w-full rounded-xl bg-green-600 py-4 font-semibold text-white shadow-md hover:bg-green-700 disabled:opacity-50"
              >
                {sending ? <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-white border-t-transparent" /> : '📤 '}
                Send to Sewer AI
              </button>
              <button type="button" onClick={() => setCurrentStep(0)} className="mt-2 w-full rounded-xl border border-gray-200 py-3 font-semibold text-gray-700">
                ← Back
              </button>
              {sendStatus.message && (
                <div
                  className={`mt-3 rounded-xl border p-3 text-sm ${
                    sendStatus.type === 'error' ? 'border-red-200 bg-red-50 text-red-700' : sendStatus.type === 'loading' ? 'border-indigo-200 bg-indigo-50 text-indigo-700' : 'border-green-200 bg-green-50 text-green-700'
                  }`}
                >
                  {sendStatus.type === 'loading' && <span className="mr-2 inline-block h-4 w-4 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />}
                  {sendStatus.message}
                </div>
              )}
            </section>
          )}

          {currentStep === 2 && (
            <section className="rounded-2xl border border-gray-200 bg-white p-4 shadow-sm">
              <h2 className="mb-3 flex items-center gap-2 font-bold text-gray-900">
                <span className="rounded-lg bg-green-100 p-2 text-base">🎥</span>
                Upload Inspection Video
              </h2>
              <div className="space-y-3">
                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase text-gray-500">Video File</label>
                  <input
                    ref={videoFileRef}
                    type="file"
                    accept="video/*"
                    className="w-full rounded-xl border border-gray-200 bg-gray-50 py-2 text-sm text-gray-600 file:mr-3 file:rounded-lg file:border-0 file:bg-indigo-600 file:px-4 file:py-2 file:font-semibold file:text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase text-gray-500">
                    Link to Project {projects.length > 0 ? `(${projects.length} available)` : '(optional)'}
                  </label>
                  {projects.length > 0 ? (
                    <select
                      value={projectIdInput}
                      onChange={(e) => setProjectIdInput(e.target.value)}
                      className="w-full rounded-xl border border-gray-200 bg-gray-50 py-3 pl-3 pr-8 text-sm"
                    >
                      <option value="">— No project —</option>
                      {projects.map((p) => {
                        const id = p._id || p.id;
                        const label = p.name || p.workOrder || id;
                        return (
                          <option key={id} value={id}>
                            {label}
                          </option>
                        );
                      })}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={projectIdInput}
                      onChange={(e) => setProjectIdInput(e.target.value)}
                      placeholder={projectsLoading ? 'Loading projects… (you can type an ID)' : 'Project ID to link video'}
                      className="w-full rounded-xl border border-gray-200 bg-gray-50 py-3 pl-3 text-sm disabled:opacity-60"
                    />
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleUploadVideo}
                  className="w-full rounded-xl bg-indigo-600 py-4 font-semibold text-white shadow-md hover:bg-indigo-700 disabled:opacity-50"
                >
                  ⬆️ Upload Video
                </button>
                {queue.length > 0 && (
                  <div className="rounded-xl border border-gray-200">
                    <p className="border-b border-gray-100 px-3 py-2 text-xs font-semibold uppercase text-gray-500">
                      Upload queue ({queue.length})
                    </p>
                    <ul className="divide-y divide-gray-100">
                      {queue.map((item) => {
                        const active = activeUpload?.id === item.id;
                        const bad = item.state === 'failed' || item.state === 'blocked';
                        return (
                          <li key={item.id} className="px-3 py-2.5">
                            <div className="flex items-center gap-2">
                              <span className="min-w-0 flex-1 truncate text-sm font-medium text-gray-800">{item.name}</span>
                              <span className="shrink-0 text-xs text-gray-400">{(item.size / 1_048_576).toFixed(1)} MB</span>
                            </div>
                            <p className={`mt-0.5 text-xs ${bad ? 'text-red-600' : 'text-gray-500'}`}>{queueLine(item)}</p>
                            {active && (
                              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-gray-200">
                                <div className="h-full bg-indigo-600 transition-[width]" style={{ width: `${activeUpload.pct}%` }} />
                              </div>
                            )}
                            {!active && (
                              <div className="mt-1.5 flex gap-3 text-xs font-semibold">
                                {item.state !== 'blocked' && (
                                  <button type="button" className="text-indigo-600" onClick={() => retryNow(item.id).then(refreshQueue).then(kickQueue)}>
                                    Retry now
                                  </button>
                                )}
                                <button type="button" className="text-gray-500" onClick={() => removeFromQueue(item.id).then(refreshQueue)}>
                                  Remove
                                </button>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
                <button type="button" onClick={() => setCurrentStep(1)} className="w-full rounded-xl border border-gray-200 py-3 font-semibold text-gray-700">
                  ← Back
                </button>
                {uploadStatus.message && (
                  <div
                    className={`rounded-xl border p-3 text-sm ${
                      uploadStatus.type === 'error' ? 'border-red-200 bg-red-50 text-red-700' : 'border-green-200 bg-green-50 text-green-700'
                    }`}
                  >
                    {uploadStatus.message}
                  </div>
                )}
              </div>
            </section>
          )}
        </main>
      </div>

      <canvas ref={canvasRef} className="hidden" />
    </>
  );
}
