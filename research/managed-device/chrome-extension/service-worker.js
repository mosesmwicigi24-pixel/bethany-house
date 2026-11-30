import { installBridge } from './transport.js';

// This committed build is deliberately inert. Research tests inject an enabled
// instance directly; no website message can change this setting.
installBridge(chrome, { enabled: false });
