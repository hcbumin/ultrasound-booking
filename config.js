// Firebase 설정
// Firebase 콘솔 → 프로젝트 설정(톱니바퀴) → 일반 → 내 앱(웹 앱) → "SDK 설정 및 구성"의 값을 붙여넣으세요.
// 값이 비어 있으면 "데모 모드"로 동작합니다 (이 브라우저에만 저장, 직원 간 공유 안 됨).
// 이 값들은 공개되어도 괜찮습니다. 데이터 보호는 firestore.rules(보안 규칙)가 담당합니다.
export const firebaseConfig = {
  apiKey: "AIzaSyC35acBGP3lzkty2IoH1OwNiAw9-PJb-VQ",
  authDomain: "sono-662cb.firebaseapp.com",
  projectId: "sono-662cb",
  storageBucket: "sono-662cb.firebasestorage.app",
  messagingSenderId: "380448573106",
  appId: "1:380448573106:web:1fba46304a05863787abab",
};

// 화면 위쪽에 표시할 이름
export const APP_TITLE = "초음파 예약 관리";
