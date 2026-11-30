import { installBridge } from './transport.js';

// Immutable default: page messages cannot enable the research bridge.
installBridge(browser, { enabled: false });
