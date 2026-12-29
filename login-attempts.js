'use strict';

/*
 * Compteurs de tentatives de connexion bornés en mémoire.
 * Les clés expirées sont purgées périodiquement et le nombre total de clés
 * reste plafonné pour empêcher une croissance mémoire par noms/IP aléatoires.
 */
function createAttemptStore(options = {}) {
  const maxKeys = Number.isSafeInteger(options.maxKeys) && options.maxKeys > 0 ? options.maxKeys : 10000;
  const sweepEvery = Number.isSafeInteger(options.sweepEvery) && options.sweepEvery > 0 ? options.sweepEvery : 256;
  const entries = new Map();
  let writes = 0;

  function isBlocked(key, max, windowMs, now = Date.now()) {
    const entry = entries.get(key);
    if (!entry) return false;
    if (now - entry.at >= windowMs) {
      entries.delete(key);
      return false;
    }
    return entry.count >= max;
  }

  function recordFailure(key, windowMs, now = Date.now()) {
    const previous = entries.get(key);
    if (!previous && ++writes % sweepEvery === 0) {
      for (const [candidate, entry] of entries) {
        if (now - entry.at >= entry.windowMs) entries.delete(candidate);
      }
    }
    if (!previous && entries.size >= maxKeys) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    const current = entries.get(key);
    if (!current || now - current.at >= windowMs) {
      entries.set(key, { count: 1, at: now, windowMs });
    } else {
      current.count++;
      current.at = current.at;
      current.windowMs = windowMs;
    }
  }

  return {
    isBlocked,
    recordFailure,
    clear(key) { entries.delete(key); },
    size() { return entries.size; }
  };
}

module.exports = { createAttemptStore };
