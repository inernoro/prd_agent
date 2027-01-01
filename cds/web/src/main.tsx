import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';
import '../../src/shared/cds-dialog.css';
import { CdsDialogProvider } from './components/ui/cds-dialog';
import { installBrowserObservations } from './lib/healing-observations';
import { prepareDecisionLink } from './lib/decisionConfirmation';
import { installVitePreloadRecovery } from './lib/chunkReload';
import { installScrollEdgeFades } from './lib/scrollEdgeFade';

prepareDecisionLink();
installVitePreloadRecovery();
const root = document.getElementById('root');
installBrowserObservations();
installScrollEdgeFades();
if (!root) throw new Error('CDS v2: #root element missing');

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <CdsDialogProvider><App /></CdsDialogProvider>
  </React.StrictMode>
);
