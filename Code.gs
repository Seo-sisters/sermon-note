/**
 * 설교 노트 — Google Apps Script 백엔드
 * 역할: (1) 구글 드라이브의 sermons.json 읽기/쓰기  (2) Gemini API로 설교 정리
 *
 * 스크립트 속성(프로젝트 설정 > 스크립트 속성)에 아래 값을 넣으세요.
 *   APP_KEY    : 앱에서 입력할 비밀번호 (아무 문자열)
 *   GEMINI_KEY : Google AI Studio에서 발급한 Gemini API 키
 *   FILE_ID    : 드라이브에 올린 sermons.json 파일 ID (비워 두면 setup()이 새로 만듦)
 *   MODEL      : (선택) 사용할 모델 이름. 기본값 gemini-2.5-flash
 */

const P = PropertiesService.getScriptProperties();

const PROMPT = `당신은 교회 설교를 정리해 주는 조력자입니다.
사용자가 설교 정보(날짜, 장소, 설교자, 제목, 본문)와 설교를 들으며 적은 원문을 줍니다.
아래 JSON 형식 하나만 출력하세요. 다른 말, 마크다운, 코드블록 표시는 넣지 마세요.

{
  "title": "설교 제목 (주어진 것이 있으면 그대로)",
  "ref": "본문 표기 예: 마태복음 1:20-25",
  "scripture": [
    { "ref": "마태복음 1장 20-25절", "verses": [["20", "절 본문"], ["21", "절 본문"]] }
  ],
  "summary": {
    "lead": "설교 전체를 꿰는 핵심 한두 문장",
    "points": [
      { "head": "포인트 제목(짧게)", "body": "2~5문장 설명. 문단은 \\n\\n 으로 구분",
        "svg": "핵심을 보여 주는 단순한 도식 SVG (규칙 3)", "cap": "그림 설명 한 줄" }
    ],
    "apply": "설교에서 말한 삶의 적용들을 ' · ' 로 이어 쓴 한 줄"
  },
  "deeper": [
    { "head": "해설 제목", "body": "3~6문장. 문단은 \\n\\n 으로 구분" }
  ]
}

규칙
1. scripture: 설교 본문 구절을 개역한글 번역으로 절마다 정확히 적으세요. 확실하지 않은 절은 지어내지 말고 빼세요.
2. summary.points: 설교 흐름 순서대로 4~7개. 설교자가 말한 내용과 의도를 지키고, 원문의 명백한 오타는 뜻에 맞게 바로잡아 정리하세요(원문은 따로 보관되므로 고치지 않아도 됩니다). 예화가 있으면 한 포인트로 요약하세요.
3. svg: points 중 정확히 2개에는 반드시 svg와 cap을 넣으세요. 대비(전→후), 흐름(→), 관계(중심과 주변)처럼 설교의 핵심을 한눈에 보여 주는 단순한 도식이어야 합니다. 나머지 포인트에는 svg 필드를 넣지 마세요.
   - <svg viewBox='0 0 320 120' xmlns='http://www.w3.org/2000/svg'> 로 시작, 속성값은 작은따옴표
   - 선과 글자는 stroke/fill='currentColor', 강조색은 #4A6FA5 하나만 (밝은 화면·어두운 화면 모두에서 보이는 색)
   - 글자는 짧게(한 덩어리 10자 이내), font-size 12~14
   - script, 링크(href), 이벤트 속성, 외부 이미지 금지
4. apply: 설교에서 실제로 말한 적용만. 없으면 설교 내용에서 자연스럽게 나오는 1~3가지.
5. deeper: 4~6개. 본문의 시대·문화 배경, 원어(히브리어·헬라어) 의미, 관련 구절(장:절 표기), 문맥과 구조, 예화의 출처 등 설교를 더 깊이 이해하게 돕는 내용. 확실하지 않은 사실은 "~로 알려져 있다", "~라는 해석이 있다"처럼 조심스럽게 쓰고, 없는 인용을 만들지 마세요.
6. 한국어 존댓말 문어체(~입니다/~합니다)로 쓰세요.`;

/* ---------- 웹앱 진입점 ---------- */

function doGet() {
  return out_({ ok: true, msg: '설교 노트 백엔드가 동작 중입니다.' });
}

function doPost(e) {
  try {
    const b = JSON.parse(e.postData.contents || '{}');
    if (!b.key || b.key !== P.getProperty('APP_KEY')) return out_({ ok: false, error: '비밀번호가 맞지 않습니다.' });

    if (b.action === 'list') return out_({ ok: true, sermons: load_().sermons });

    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      if (b.action === 'add') {
        const s = summarize_(b.meta || {}, String(b.raw || ''));
        const d = load_();
        d.sermons.push(s);
        save_(d);
        return out_({ ok: true, sermon: s });
      }
      if (b.action === 'delete') {
        const d = load_();
        d.sermons = d.sermons.filter(x => x.id !== b.id);
        save_(d);
        return out_({ ok: true });
      }
    } finally {
      lock.releaseLock();
    }
    return out_({ ok: false, error: '알 수 없는 요청입니다.' });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  }
}

/* ---------- Gemini ---------- */

function summarize_(m, raw) {
  if (!raw.trim()) throw new Error('설교 내용이 비어 있습니다.');
  const key = P.getProperty('GEMINI_KEY');
  if (!key) throw new Error('GEMINI_KEY가 설정되지 않았습니다.');
  const model = P.getProperty('MODEL') || 'gemini-2.5-flash';

  const user = [
    '날짜: ' + (m.date || ''), '장소: ' + (m.place || ''), '설교자: ' + (m.preacher || ''),
    '제목: ' + (m.title || ''), '본문: ' + (m.ref || ''), '', '[설교 원문]', raw
  ].join('\n');

  const res = UrlFetchApp.fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
    {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify({
        systemInstruction: { parts: [{ text: PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.4 }
      })
    });

  const j = JSON.parse(res.getContentText());
  if (res.getResponseCode() !== 200) throw new Error('Gemini 오류: ' + (j.error && j.error.message || res.getResponseCode()));
  const txt = (j.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  const g = JSON.parse(txt.replace(/^\s*```(json)?/i, '').replace(/```\s*$/, ''));

  const date = m.date || Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  return {
    id: 's-' + date.replace(/-/g, '') + '-' + Date.now().toString(36).slice(-4),
    date: date,
    place: m.place || '',
    preacher: m.preacher || '',
    title: m.title || g.title || '(제목 없음)',
    ref: m.ref || g.ref || '',
    version: '본문: 개역한글',
    scripture: g.scripture || [],
    summary: g.summary || {},
    deeper: g.deeper || [],
    original: raw,
    created: new Date().toISOString(),
    by: model
  };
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
  const t = file_().getBlob().getDataAsString('UTF-8');
  const d = JSON.parse(t || '{}');
  d.sermons = d.sermons || [];
  return d;
}

function save_(d) {
  file_().setContent(JSON.stringify(d, null, 1));
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------- 설치 확인용: 편집기에서 한 번 실행 ---------- */

function setup() {
  ['APP_KEY', 'GEMINI_KEY'].forEach(k => { if (!P.getProperty(k)) Logger.log('⚠ 스크립트 속성 ' + k + ' 이(가) 비어 있습니다.'); });
  const d = load_();
  Logger.log('sermons.json 연결됨: ' + file_().getName() + ' / 설교 ' + d.sermons.length + '편');
  const r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
    { headers: { 'x-goog-api-key': P.getProperty('GEMINI_KEY') || '' }, muteHttpExceptions: true });
  Logger.log('Gemini 연결: ' + (r.getResponseCode() === 200 ? '정상' : '실패 ' + r.getResponseCode()));
}
