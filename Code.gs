/**
 * 설교 노트 — Google Apps Script 백엔드 (ChatGPT / OpenAI API 버전)
 * 역할: (1) 구글 드라이브 sermons.json 읽기·쓰기  (2) ChatGPT로 설교 정리  (3) 장면 그림 생성·저장
 *
 * 스크립트 속성(프로젝트 설정 > 스크립트 속성)
 *   APP_KEY       : 앱 비밀번호
 *   OPENAI_KEY    : platform.openai.com 에서 발급한 API 키 (sk-...)
 *   FILE_ID       : 드라이브 sermons.json 파일 ID
 *   OPENAI_MODEL  : (선택) 정리용 모델. 기본 gpt-5.5
 *   IMAGE_MODEL   : (선택) 그림 모델. 기본 gpt-image-2
 *   IMAGE_QUALITY : (선택) low / medium / high. 기본 medium
 *   IMG_FOLDER_ID : (자동) 그림 저장 폴더. 비워 두면 처음 그림을 만들 때 자동 생성
 */

const P = PropertiesService.getScriptProperties();
const API = 'https://api.openai.com/v1/';

const PROMPT = `당신은 교회 설교를 정리해 주는 조력자입니다.
사용자가 설교 정보(날짜, 장소, 설교자, 제목, 본문)와 설교를 들으며 적은 원문을 줍니다.
아래 형식의 JSON 객체 하나만 출력하세요.

{
  "title": "설교 제목 (주어진 것이 있으면 그대로)",
  "ref": "본문 표기 예: 마태복음 1:20-25",
  "scripture": [
    { "ref": "마태복음 1장 20-25절", "verses": [["20", "절 본문"], ["21", "절 본문"]] }
  ],
  "summary": {
    "lead": "설교 전체를 꿰는 핵심 한두 문장",
    "points": [ { "head": "포인트 제목(짧게)", "body": "2~5문장 설명. 문단은 \\n\\n 으로 구분" } ],
    "apply": "설교에서 말한 삶의 적용들을 ' · ' 로 이어 쓴 한 줄"
  },
  "deeper": [ { "head": "해설 제목", "body": "3~6문장. 문단은 \\n\\n 으로 구분" } ],
  "scene": { "point": 0, "prompt": "영어 장면 묘사", "cap": "그림 설명 한 줄(한국어)" }
}

규칙
1. scripture: 설교 본문 구절을 개역한글 번역으로 절마다 정확히 적으세요. 확실하지 않은 절은 지어내지 말고 빼세요.
2. summary.points: 설교 흐름 순서대로 4~7개. 설교자의 내용과 의도를 지키고, 원문의 명백한 오타는 뜻에 맞게 바로잡아 정리하세요. 예화가 있으면 한 포인트로 요약하세요.
3. apply: 설교에서 실제로 말한 적용만. 없으면 설교에서 자연스럽게 나오는 1~3가지.
4. deeper: 4~6개. 본문의 시대·문화 배경, 원어(히브리어·헬라어) 의미, 관련 구절(장:절), 문맥과 구조, 예화의 출처 등. 확실하지 않은 사실은 "~로 알려져 있다"처럼 조심스럽게 쓰고, 없는 인용을 만들지 마세요.
5. scene: 설교에서 가장 인상적인 한 장면(예화의 한 순간, 본문 속 장면 등)을 골라 그림으로 그릴 수 있게 묘사하세요.
   - point: 그 장면이 속한 points의 번호(0부터 시작)
   - prompt: 영어 2~4문장. 누가, 어디서, 무엇을 하는지, 빛과 분위기를 구체적으로. 글자·숫자·말풍선은 넣지 않게.
   - cap: 그림 아래 붙일 한국어 한 줄
6. 한국어 존댓말 문어체(~입니다/~합니다)로 쓰세요.`;

const SCENE_ONLY = `아래는 이미 정리된 설교입니다. 그림으로 그릴 가장 인상적인 한 장면을 골라
{"scene":{"point":번호(0부터),"prompt":"영어 2~4문장 장면 묘사(글자 없이)","cap":"한국어 한 줄"}} 형식의 JSON 객체 하나만 출력하세요.`;

const STYLE = ' Style: gentle hand-drawn watercolor and ink illustration for a sermon notebook, ' +
  'clean bright white paper background (not cream, not beige), muted navy and slate-blue palette with a few small warm accents, ' +
  'soft natural light, calm and reverent mood, simple composition with generous white space. ' +
  'Absolutely no text, letters, numbers, captions or speech bubbles.';

/* ---------- 웹앱 진입점 ---------- */

function doGet() { return out_({ ok: true, msg: '설교 노트 백엔드가 동작 중입니다.' }); }

function doPost(e) {
  try {
    const b = JSON.parse(e.postData.contents || '{}');
    if (!b.key || b.key !== P.getProperty('APP_KEY')) return out_({ ok: false, error: '비밀번호가 맞지 않습니다.' });

    if (b.action === 'list') return out_({ ok: true, sermons: load_().sermons });
    if (b.action === 'img') return out_({ ok: true, data: imgData_(b.file) });

    if (b.action === 'add') {
      const s = summarize_(b.meta || {}, String(b.raw || ''));
      const warn = illustrate_(s, s._scene);
      delete s._scene;
      withLock_(() => { const d = load_(); d.sermons.push(s); save_(d); });
      return out_({ ok: true, sermon: s, warn: warn });
    }
    if (b.action === 'illustrate') {
      const d0 = load_(), s = d0.sermons.find(x => x.id === b.id);
      if (!s) throw new Error('설교를 찾을 수 없습니다.');
      const g = chat_(SCENE_ONLY, JSON.stringify({ title: s.title, ref: s.ref, summary: s.summary }));
      const warn = illustrate_(s, g.scene);
      if (warn) throw new Error(warn);
      withLock_(() => { const d = load_(); d.sermons = d.sermons.map(x => x.id === s.id ? s : x); save_(d); });
      return out_({ ok: true, sermon: s });
    }
    if (b.action === 'delete') {
      withLock_(() => { const d = load_(); d.sermons = d.sermons.filter(x => x.id !== b.id); save_(d); });
      return out_({ ok: true });
    }
    return out_({ ok: false, error: '알 수 없는 요청입니다.' });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  }
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { fn(); } finally { lock.releaseLock(); }
}

/* ---------- OpenAI ---------- */

function openai_(path, body) {
  const key = P.getProperty('OPENAI_KEY');
  if (!key) throw new Error('OPENAI_KEY가 설정되지 않았습니다.');
  const res = UrlFetchApp.fetch(API + path, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + key }, payload: JSON.stringify(body)
  });
  const j = JSON.parse(res.getContentText());
  if (res.getResponseCode() !== 200) throw new Error('OpenAI 오류: ' + (j.error && j.error.message || res.getResponseCode()));
  return j;
}

function chat_(system, user) {
  const j = openai_('chat/completions', {
    model: P.getProperty('OPENAI_MODEL') || 'gpt-5.5',
    response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
  });
  const txt = j.choices?.[0]?.message?.content || '';
  return JSON.parse(txt.replace(/^\s*```(json)?/i, '').replace(/```\s*$/, ''));
}

function summarize_(m, raw) {
  if (!raw.trim()) throw new Error('설교 내용이 비어 있습니다.');
  const user = [
    '날짜: ' + (m.date || ''), '장소: ' + (m.place || ''), '설교자: ' + (m.preacher || ''),
    '제목: ' + (m.title || ''), '본문: ' + (m.ref || ''), '', '[설교 원문]', raw
  ].join('\n');
  const g = chat_(PROMPT, user);
  const date = m.date || Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  return {
    id: 's-' + date.replace(/-/g, '') + '-' + Date.now().toString(36).slice(-4),
    date: date, place: m.place || '', preacher: m.preacher || '',
    title: m.title || g.title || '(제목 없음)', ref: m.ref || g.ref || '',
    version: '본문: 개역한글',
    scripture: g.scripture || [], summary: g.summary || {}, deeper: g.deeper || [],
    original: raw, created: new Date().toISOString(),
    by: P.getProperty('OPENAI_MODEL') || 'gpt-5.5',
    _scene: g.scene
  };
}

/* 장면 그림: 생성 → 드라이브 저장 → 해당 포인트에 img 기록. 실패하면 경고 문구 반환(설교 저장은 계속) */
function illustrate_(s, scene) {
  try {
    const pts = (s.summary && s.summary.points) || [];
    if (!scene || !scene.prompt || !pts.length) return '그림으로 그릴 장면을 찾지 못했습니다.';
    const i = Math.min(Math.max(parseInt(scene.point, 10) || 0, 0), pts.length - 1);
    const j = openai_('images/generations', {
      model: P.getProperty('IMAGE_MODEL') || 'gpt-image-2',
      prompt: scene.prompt + STYLE,
      size: '1536x1024',
      quality: P.getProperty('IMAGE_QUALITY') || 'medium',
      output_format: 'jpeg', output_compression: 82, n: 1
    });
    const b64 = j.data && j.data[0] && j.data[0].b64_json;
    if (!b64) return '그림 응답이 비어 있습니다.';
    const f = folder_().createFile(Utilities.newBlob(Utilities.base64Decode(b64), 'image/jpeg', s.id + '.jpg'));
    pts.forEach(p => { delete p.img; delete p.imgCap; });
    pts[i].img = f.getId();
    pts[i].imgCap = scene.cap || '';
    return '';
  } catch (err) {
    return '그림을 만들지 못했습니다: ' + (err && err.message || err);
  }
}

function folder_() {
  const id = P.getProperty('IMG_FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  const f = DriveApp.createFolder('설교노트_그림');
  P.setProperty('IMG_FOLDER_ID', f.getId());
  return f;
}

function imgData_(fileId) {
  const b = DriveApp.getFileById(fileId).getBlob();
  return 'data:' + b.getContentType() + ';base64,' + Utilities.base64Encode(b.getBytes());
}

/* ---------- 드라이브 ---------- */

function file_() {
  const id = P.getProperty('FILE_ID');
  if (id) return DriveApp.getFileById(id);
  const f = DriveApp.createFile('sermons.json', '{"sermons":[]}', 'application/json');
  P.setProperty('FILE_ID', f.getId());
  return f;
}
function load_() {
  const d = JSON.parse(file_().getBlob().getDataAsString('UTF-8') || '{}');
  d.sermons = d.sermons || [];
  return d;
}
function save_(d) { file_().setContent(JSON.stringify(d, null, 1)); }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/* ---------- 설치 확인용: 편집기에서 한 번 실행 ---------- */

function setup() {
  ['APP_KEY', 'OPENAI_KEY'].forEach(k => { if (!P.getProperty(k)) Logger.log('⚠ 스크립트 속성 ' + k + ' 이(가) 비어 있습니다.'); });
  Logger.log('sermons.json 연결됨: 설교 ' + load_().sermons.length + '편');
  Logger.log('그림 폴더: ' + folder_().getName());
  const r = UrlFetchApp.fetch(API + 'models', { headers: { Authorization: 'Bearer ' + (P.getProperty('OPENAI_KEY') || '') }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) { Logger.log('OpenAI 연결 실패 ' + r.getResponseCode()); return; }
  const ids = JSON.parse(r.getContentText()).data.map(m => m.id);
  [P.getProperty('OPENAI_MODEL') || 'gpt-5.5', P.getProperty('IMAGE_MODEL') || 'gpt-image-2'].forEach(m =>
    Logger.log((ids.indexOf(m) >= 0 ? '✓ 사용 가능: ' : '⚠ 목록에 없음: ') + m));
  Logger.log('참고 — 사용 가능한 gpt 모델: ' + ids.filter(x => /^gpt/.test(x)).sort().join(', '));
}
