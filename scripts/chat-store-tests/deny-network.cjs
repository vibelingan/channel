const { Socket } = require('node:net');
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const a = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof a === 'string' && a.startsWith('/')) return connect.apply(this, args);
  if (a && a.path && a.path.startsWith('/')) return connect.apply(this, args);
  throw Error('Offline fixture: no network allowed');
};
globalThis.fetch = async () => {
  throw Error('Offline fixture: no fetch allowed');
};
