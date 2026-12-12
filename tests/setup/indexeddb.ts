/**
 * Vitest setup: registers fake-indexeddb as the global IndexedDB implementation.
 *
 * jsdom ships neither `indexedDB` nor `IDBKeyRange` (04-RESEARCH.md Pitfall 16), so every
 * persistence test would die with `indexedDB is not defined`. Importing the auto entry installs
 * the in-memory implementation on the test globals; production code keeps using the platform.
 */
import 'fake-indexeddb/auto';
