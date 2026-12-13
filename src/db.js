// Everything personal is saved on this device only (IndexedDB): chats, your profile and KIE's memories.
// Nothing is stored on a server; it stays here even offline and in the installed app.
const DB = 'kie-chats', CHATS = 'chats', KV = 'kv';

let dbP;
function open() {
  dbP ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CHATS)) db.createObjectStore(CHATS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(KV)) db.createObjectStore(KV);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbP;
}

async function run(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

export const loadChats = async () =>
  ((await run(CHATS, 'readonly', (s) => s.getAll())) || []).sort((a, b) => b.updated - a.updated);
export const saveChat = (chat) => run(CHATS, 'readwrite', (s) => s.put(chat));
export const deleteChat = (id) => run(CHATS, 'readwrite', (s) => s.delete(id));
export const deleteAllChats = () => run(CHATS, 'readwrite', (s) => s.clear());

export const getItem = async (key, fallback) => (await run(KV, 'readonly', (s) => s.get(key))) ?? fallback;
export const setItem = (key, value) => run(KV, 'readwrite', (s) => s.put(value, key));

// Ask the browser not to clear our data when the phone is low on space.
export const persist = () => navigator.storage?.persist?.().catch(() => {});
