import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import './styles/tokens.css';
import './styles/global.css';
import { App } from './App';
import { pwaInstallController } from './pwa/installPrompt';
import { pwaUpdateController } from './pwa/updateController';
import { applyThemeToDocument, loadSettings } from './storage/settings';

// Capture beforeinstallprompt & standalone status immediately before first render
pwaInstallController.init();

// Register Service Worker & wire on-demand / visibility-resume update checks
pwaUpdateController.init((callbacks) =>
  registerSW({
    immediate: true,
    onNeedRefresh: callbacks.onNeedRefresh,
    onRegisteredSW: (_swUrl, registration) => {
      callbacks.onRegistered(registration);
    },
    onRegisterError: callbacks.onRegisterError,
  }),
);

// Apply saved theme immediately before first paint to prevent flash
applyThemeToDocument(loadSettings().theme);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
