// 데모 모드 저장소: 이 브라우저의 localStorage에만 저장 (다른 탭과는 동기화)
// Firebase 저장소(store-firebase.js)와 같은 함수들을 제공합니다.

const KEY = 'usg-demo-v1';
const empty = () => ({ reservations: [], days: {}, settings: null, users: [], logs: [] });

export function createLocalStore() {
  const listeners = new Set();
  const load = () => {
    try {
      return Object.assign(empty(), JSON.parse(localStorage.getItem(KEY)) || {});
    } catch {
      return empty();
    }
  };
  let db = load();
  const emit = () => listeners.forEach((fn) => fn());
  const save = () => {
    localStorage.setItem(KEY, JSON.stringify(db));
    emit();
  };
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) {
      db = load();
      emit();
    }
  });

  const me = { email: 'demo@local', name: '데모 사용자', admin: true };
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const now = () => Date.now();
  const meta = () => ({ updatedAt: now(), updatedBy: me.email, updatedByName: me.name });
  const log = (entry) => {
    db.logs.unshift({ id: uid(), ...entry, at: now(), byEmail: me.email, byName: me.name });
    if (db.logs.length > 2000) db.logs.length = 2000;
  };
  const watch = (compute, cb) => {
    const fn = () => cb(compute());
    listeners.add(fn);
    setTimeout(fn, 0);
    return () => listeners.delete(fn);
  };
  const clone = (x) => JSON.parse(JSON.stringify(x));

  return {
    mode: 'demo',
    onAuth(cb) {
      setTimeout(() => cb(me), 0);
    },
    async signIn() {},
    async signOut() {
      location.reload();
    },

    watchReservations(start, end, cb) {
      return watch(() => clone(db.reservations.filter((r) => r.date >= start && r.date <= end)), cb);
    },
    watchDays(start, end, cb) {
      return watch(() => clone(Object.fromEntries(Object.entries(db.days).filter(([d]) => d >= start && d <= end))), cb);
    },
    watchSettings(cb) {
      return watch(() => clone(db.settings), cb);
    },
    watchUsers(cb) {
      return watch(() => clone(db.users), cb);
    },

    async addReservation(data, logEntry) {
      const r = { id: uid(), ...data, createdAt: now(), createdBy: me.email, createdByName: me.name, ...meta() };
      db.reservations.push(r);
      log({ ...logEntry, resId: r.id });
      save();
      return r.id;
    },
    async updateReservation(id, patch, logEntry) {
      const r = db.reservations.find((x) => x.id === id);
      if (!r) throw new Error('예약을 찾을 수 없습니다');
      Object.assign(r, patch, meta());
      log({ ...logEntry, resId: id });
      save();
    },
    async deleteReservation(id, logEntry) {
      db.reservations = db.reservations.filter((x) => x.id !== id);
      log({ ...logEntry, resId: id });
      save();
    },
    async setDay(date, data, logEntry) {
      db.days[date] = { ...(db.days[date] || {}), ...data, date, ...meta() };
      log(logEntry);
      save();
    },
    async saveSettings(data, logEntry) {
      db.settings = { ...data, ...meta() };
      log(logEntry);
      save();
    },
    async saveUser(email, data, logEntry) {
      const i = db.users.findIndex((u) => u.id === email);
      const u = { ...(i >= 0 ? db.users[i] : {}), ...data, id: email, email, ...meta() };
      if (i >= 0) db.users[i] = u;
      else db.users.push(u);
      log(logEntry);
      save();
    },
    async deleteUser(email, logEntry) {
      db.users = db.users.filter((u) => u.id !== email);
      log(logEntry);
      save();
    },

    async searchByName(q) {
      return clone(db.reservations.filter((r) => (r.name || '').includes(q)).slice(0, 200));
    },
    async fetchReservations(start, end) {
      return clone(db.reservations.filter((r) => r.date >= start && r.date <= end));
    },
    async fetchDay(date) {
      return clone(db.days[date] || null);
    },
    async fetchLogs(n) {
      return clone(db.logs.slice(0, n));
    },

    // 데모 전용
    async bulkAddDemo(list, days) {
      list.forEach((data) => {
        db.reservations.push({ id: uid(), ...data, createdAt: now(), createdBy: me.email, createdByName: '샘플', ...meta(), updatedByName: '샘플' });
      });
      Object.entries(days).forEach(([d, v]) => {
        db.days[d] = { ...(db.days[d] || {}), ...v, date: d, ...meta() };
      });
      log({ action: '샘플', detail: `샘플 예약 ${list.length}건 추가` });
      save();
    },
    async resetDemo() {
      db = empty();
      save();
    },
  };
}
