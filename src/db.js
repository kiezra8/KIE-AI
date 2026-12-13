// Chats are saved on this device only (IndexedDB), so they're there even offline and in the installed app.
const DB = 'kie-chats', STORE = 'chats';

let dbP;
function open() {
  dbP ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbP;
}

async function run(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

export const loadChats = async () =>
  ((await run('readonly', (s) => s.getAll())) || []).sort((a, b) => b.updated - a.updated);
export const saveChat = (chat) => run('readwrite', (s) => s.put(chat));
export const deleteChat = (id) => run('readwrite', (s) => s.delete(id));

// Ask the browser not to clear our data when the phone is low on space.
export const persist = () => navigator.storage?.persist?.().catch(() => {});
