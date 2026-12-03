// Firebase(Firestore + 구글 로그인) 저장소 — 모든 직원 화면이 실시간으로 동기화됩니다.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut as fbSignOut, onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, collection, doc, getDoc, getDocs, onSnapshot, query, where, orderBy, limit,
  writeBatch, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

export function createFirebaseStore(config) {
  const app = initializeApp(config);
  const auth = getAuth(app);
  const db = getFirestore(app);
  let me = null;

  const col = (name) => collection(db, name);
  const rows = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const meta = () => ({ updatedAt: serverTimestamp(), updatedBy: me.email, updatedByName: me.name });
  const addLog = (batch, entry) =>
    batch.set(doc(col('logs')), { ...entry, at: serverTimestamp(), byEmail: me.email, byName: me.name });

  return {
    mode: 'firebase',

    onAuth(cb) {
      onAuthStateChanged(auth, async (u) => {
        if (!u) {
          me = null;
          cb(null);
          return;
        }
        const email = (u.email || '').toLowerCase();
        try {
          const us = await getDoc(doc(db, 'users', email));
          if (us.exists() && us.data().active !== false) {
            const d = us.data();
            me = { email, name: d.name || u.displayName || email, admin: d.role === 'admin' };
            cb(me);
            return;
          }
          // 명단에 없는데 설정을 읽을 수 있으면 = 보안 규칙에 적힌 소유자 → 관리자로 자동 등록
          await getDoc(doc(db, 'settings', 'main'));
          me = { email, name: u.displayName || email, admin: true };
          const b = writeBatch(db);
          b.set(doc(db, 'users', email), {
            email, name: me.name, role: 'admin', active: true, ...meta(),
          });
          addLog(b, { action: '직원', detail: `소유자 관리자 자동 등록: ${email}` });
          await b.commit();
          cb(me);
        } catch (e) {
          console.warn(e);
          me = null;
          cb({ denied: true, email });
        }
      });
    },
    signIn() {
      return signInWithPopup(auth, new GoogleAuthProvider());
    },
    signOut() {
      return fbSignOut(auth);
    },

    watchReservations(start, end, cb, onErr) {
      const q = query(col('reservations'), where('date', '>=', start), where('date', '<=', end));
      return onSnapshot(q, (s) => cb(rows(s)), onErr);
    },
    watchDays(start, end, cb, onErr) {
      const q = query(col('days'), where('date', '>=', start), where('date', '<=', end));
      return onSnapshot(q, (s) => cb(Object.fromEntries(s.docs.map((d) => [d.id, d.data()]))), onErr);
    },
    watchSettings(cb, onErr) {
      return onSnapshot(doc(db, 'settings', 'main'), (s) => cb(s.exists() ? s.data() : null), onErr);
    },
    watchUsers(cb, onErr) {
      return onSnapshot(col('users'), (s) => cb(rows(s)), onErr);
    },

    async addReservation(data, logEntry) {
      const b = writeBatch(db);
      const ref = doc(col('reservations'));
      b.set(ref, { ...data, createdAt: serverTimestamp(), createdBy: me.email, createdByName: me.name, ...meta() });
      addLog(b, { ...logEntry, resId: ref.id });
      await b.commit();
      return ref.id;
    },
    async updateReservation(id, patch, logEntry) {
      const b = writeBatch(db);
      b.update(doc(db, 'reservations', id), { ...patch, ...meta() });
      addLog(b, { ...logEntry, resId: id });
      await b.commit();
    },
    async deleteReservation(id, logEntry) {
      const b = writeBatch(db);
      b.delete(doc(db, 'reservations', id));
      addLog(b, { ...logEntry, resId: id });
      await b.commit();
    },
    async setDay(date, data, logEntry) {
      const b = writeBatch(db);
      b.set(doc(db, 'days', date), { ...data, date, ...meta() }, { merge: true });
      addLog(b, logEntry);
      await b.commit();
    },
    async saveSettings(data, logEntry) {
      const b = writeBatch(db);
      b.set(doc(db, 'settings', 'main'), { ...data, ...meta() });
      addLog(b, logEntry);
      await b.commit();
    },
    async saveUser(email, data, logEntry) {
      const b = writeBatch(db);
      b.set(doc(db, 'users', email), { ...data, email, ...meta() }, { merge: true });
      addLog(b, logEntry);
      await b.commit();
    },
    async deleteUser(email, logEntry) {
      const b = writeBatch(db);
      b.delete(doc(db, 'users', email));
      addLog(b, logEntry);
      await b.commit();
    },

    // 이름 앞부분으로 검색 (예: "김" → 김씨 전체, "김민" → 김민○)
    async searchByName(q) {
      const s = await getDocs(query(col('reservations'), where('name', '>=', q), where('name', '<=', q + ''), limit(200)));
      return rows(s);
    },
    async fetchReservations(start, end) {
      const s = await getDocs(query(col('reservations'), where('date', '>=', start), where('date', '<=', end)));
      return rows(s);
    },
    async fetchDay(date) {
      const s = await getDoc(doc(db, 'days', date));
      return s.exists() ? s.data() : null;
    },
    async fetchLogs(n) {
      const s = await getDocs(query(col('logs'), orderBy('at', 'desc'), limit(n)));
      return rows(s);
    },
  };
}
