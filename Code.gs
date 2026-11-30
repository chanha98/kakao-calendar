/**
 * 카톡 단톡방 메시지 → 구글 캘린더 반자동 반영
 *
 * iOS 단축어가 이 웹앱으로 POST(JSON) 요청을 보냅니다.
 *   { "secret": "...", "action": "parse", "text": "카톡 내용", "images": "base64 (여러 장이면 줄바꿈으로 구분, 선택)" }
 *     → { ok, summary, token }   (token이 비어 있으면 반영할 내용 없음)
 *   { "secret": "...", "action": "apply", "token": "..." }
 *     → { ok, summary }
 */

const TZ = 'Asia/Seoul';
const CACHE_TTL_SEC = 600;          // 미리보기 후 10분 안에 승인해야 함
const EVENT_LOOKAHEAD_DAYS = 90;    // 기존 일정 매칭 범위 (앞으로)
const EVENT_LOOKBACK_DAYS = 7;      // 기존 일정 매칭 범위 (지난 일정)

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const cfg = getConfig_();
    const user = resolveUser_(String(body.secret || '').trim(), cfg);
    if (!user) {
      return json_({ ok: false, summary: '인증 실패: 개인 코드가 맞지 않거나 사용이 중지되었습니다. 관리자에게 문의해 주세요.' });
    }
    if (body.action === 'parse') {
      if (!useQuota_(user, cfg)) {
        return json_({ ok: false, summary: '오늘 사용 횟수(' + cfg.dailyLimit + '회)를 모두 썼습니다. 내일 다시 이용해 주세요.' });
      }
      return json_(handleParse_(String(body.text || ''), cfg, user, parseImages_(body.images), cleanLabel_(body.label)));
    }
    if (body.action === 'apply') return json_(handleApply_(String(body.token || ''), cfg, user));
    return json_({ ok: false, summary: '알 수 없는 action: ' + body.action });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, summary: '오류: ' + (err && err.message ? err.message : err) });
  }
}

// 브라우저로 열면 등록 페이지, ?page=app 이면 PC용 사용 페이지
function doGet(e) {
  const params = (e && e.parameter) || {};
  if (params.page === 'app') {
    const a = HtmlService.createTemplateFromFile('App');
    a.initialCode = /^[\w-]{1,64}$/.test(params.code || '') ? params.code : '';   // 스크립트에 그대로 넣으므로 문자 제한
    return a.evaluate()
      .setTitle('카톡→캘린더')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }
  const t = HtmlService.createTemplateFromFile('Register');
  t.ownerEmail = CalendarApp.getDefaultCalendar().getId();  // 기본 캘린더 ID = 관리자 이메일 (추가 권한 불필요)
  t.appUrl = ScriptApp.getService().getUrl() + '?page=app';
  return t.evaluate()
    .setTitle('카톡→캘린더 등록')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ---------------------------------------------------------------- PC 웹 페이지 (App.html → google.script.run)

/** App.html에서 호출: { secret, text, images: [base64...], label } → { ok, summary, token, items, note } */
function webParse(req) {
  return webCall_(req, function (cfg, user) {
    if (!useQuota_(user, cfg)) {
      return { ok: false, summary: '오늘 사용 횟수(' + cfg.dailyLimit + '회)를 모두 썼습니다. 내일 다시 이용해 주세요.' };
    }
    return handleParse_(String(req.text || ''), cfg, user, parseImages_(req.images || []), cleanLabel_(req.label), true);
  });
}

/** App.html에서 호출: { secret, token, skip: [제외할 항목 번호(0부터)] } → { ok, summary } */
function webApply(req) {
  return webCall_(req, function (cfg, user) {
    return handleApply_(String(req.token || ''), cfg, user, req.skip || []);
  });
}

function webCall_(req, fn) {
  try {
    req = req || {};
    const cfg = getConfig_();
    const user = resolveUser_(String(req.secret || '').trim(), cfg);
    if (!user) return { ok: false, authFailed: true, summary: '인증 실패: 개인 코드가 맞지 않거나 사용이 중지되었습니다. 관리자에게 문의해 주세요.' };
    return fn(cfg, user);
  } catch (err) {
    console.error(err);
    return { ok: false, summary: '오류: ' + (err && err.message ? err.message : err) };
  }
}

function getConfig_() {
  const p = PropertiesService.getScriptProperties();
  const get = function (k) { return p.getProperty(k) || CONFIG[k] || ''; };
  const cfg = {
    apiKey: get('CLAUDE_API_KEY'),
    calendarId: get('CALENDAR_ID') || 'primary',
    secret: get('SHARED_SECRET'),
    roomName: get('ROOM_NAME'),
    model: get('CLAUDE_MODEL') || 'claude-sonnet-5-5',
    invite: get('INVITE_CODE'),
    dailyLimit: Number(get('DAILY_LIMIT')) || 20,
    maxUsers: Number(get('MAX_USERS')) || 30,
    shortcutUrl: get('SHORTCUT_URL'),
  };
  if (!/^sk-ant-/.test(cfg.apiKey)) throw new Error('Config.gs의 CLAUDE_API_KEY가 설정되지 않았습니다.');
  return cfg;
}

function getCalendar_(calendarId) {
  const cal = calendarId === 'primary'
    ? CalendarApp.getDefaultCalendar()
    : CalendarApp.getCalendarById(calendarId);
  if (!cal) throw new Error('캘린더에 접근할 수 없습니다. 캘린더 공유가 해제되었는지 확인해 주세요.');
  return cal;
}

// ---------------------------------------------------------------- parse

/**
 * 단축어가 보낸 제목 접두어(예: "M씨어터/ENEMY"). 극장·공연명은 일정표 안에 없는 경우가 많아 사람이 입력.
 * 비어 있으면 접두어를 붙이지 않음
 */
function cleanLabel_(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim().replace(/[_\s]+$/, '').slice(0, 30);
}

/** 제목 앞에 "접두어_" 붙이기. 이미 어떤 접두어("…_")든 붙어 있는 기존 일정 제목은 그 접두어를 유지 */
function withLabel_(title, label, oldTitle) {
  title = String(title || '').trim();
  if (!title) return title;
  let prefix = label;
  if (oldTitle) {
    const m = String(oldTitle).match(/^([^_]{1,30}\/[^_]{0,30})_/);   // 기존 "극장/공연_" 접두어
    prefix = m ? m[1] : (label && String(oldTitle).indexOf(label + '_') === 0 ? label : '');
  }
  if (!prefix || title.indexOf(prefix + '_') === 0) return title;
  return prefix + '_' + title;
}

/** forWeb: PC 페이지용 — 미리보기를 줄이지 않고, 항목별 목록(items)을 따로 돌려줌 */
function handleParse_(text, cfg, user, images, label, forWeb) {
  images = images || [];
  if (label) cfg = Object.assign({}, cfg, { label: label });
  const extracted = extractMessages_(text, user.stateKey);
  if (!extracted.messages.trim() && !images.length) {
    return { ok: true, summary: extracted.isExport
      ? '지난번 이후 새 메시지가 없습니다.'
      : '분석할 텍스트가 없습니다.\n\n' + receivedInfo_(text, images) };
  }

  const cal = getCalendar_(user.calendarId);
  const events = listEvents_(cal);
  const slim = eventsForPrompt_(events, label);
  const actions = callClaude_(extracted.messages, slim.list, cfg, images);
  actions.forEach(function (a) {   // 짧은 id(e1, e2…)를 원래 일정 id로 되돌림
    if (a.event_id && slim.idMap[a.event_id]) a.event_id = slim.idMap[a.event_id];
  });
  const cost = user.isOwner ? costLine_() : '';   // 비용은 관리자에게만 표시

  if (!actions.length) {
    // 새 메시지는 확인했으니 다음엔 건너뛰도록 처리 시각만 저장
    if (extracted.latestTs) saveLastTs_(user.stateKey, extracted.latestTs);
    return { ok: true, summary: '일정·소품 관련 내용이 없습니다.\n\n' + receivedInfo_(text, images) + (cost ? '\n' + cost : '') };
  }

  const byId = {};
  events.forEach(function (ev) { byId[ev.id] = ev; });

  // 제목 접두어: 새 일정에는 이번 요청의 접두어, 기존 일정 제목을 바꿀 때는 그 일정이 갖고 있던 접두어 유지
  actions.forEach(function (a) {
    if (!a.title) return;
    const old = a.event_id && byId[a.event_id];
    a.title = withLabel_(a.title, label, old && old.title);
  });

  const token = Utilities.getUuid();
  CacheService.getScriptCache().put(
    'pending:' + token,
    JSON.stringify({ user: user.code, actions: actions, latestTs: extracted.latestTs }),
    CACHE_TTL_SEC
  );

  const note = (label ? '\n제목 앞: ' + label + '_' : '') + (cost ? '\n' + cost : '');
  if (forWeb) {
    return { ok: true, token: token, summary: fullSummary_(actions, byId) + note, note: note.trim(),
      items: actions.map(function (a, i) { return { type: a.type, text: actionLines_(a, i, byId).join('\n') }; }) };
  }
  return { ok: true, token: token, summary: formatSummary_(actions, byId) + note };
}

/** 결과가 없을 때 서버가 실제로 받은 내용을 알려줌 (단축어가 이미지를 못 보낸 경우 등 원인 파악용) */
function receivedInfo_(text, images) {
  const t = String(text || '').trim();
  const head = t.replace(/\s+/g, ' ').slice(0, 40);
  return '(받은 내용: 이미지·PDF ' + images.length + '개, 글 ' + t.length + '자' +
    (t && !images.length ? ' "' + head + (t.length > 40 ? '…' : '') + '"' : '') + ')';
}

const MAX_IMAGES_ = 8;
const MAX_IMAGE_B64_ = 6.5 * 1024 * 1024;   // base64 기준 약 5MB (Claude API 이미지 한도)

/**
 * 단축어가 보낸 이미지(base64) 정리.
 * 문자열(여러 장이면 쉼표로 구분) 또는 배열 모두 받음. data:...;base64, 접두어도 허용(쉼표로 잘린 뒤 버려짐).
 */
function parseImages_(raw) {
  if (!raw) return [];
  // 구분자는 쉼표(,)만. base64 인코딩 옵션에 따라 중간에 줄바꿈이 들어갈 수 있어 공백·줄바꿈은 지움
  const parts = Array.isArray(raw) ? raw : String(raw).split(',');
  const list = parts
    .map(function (s) { return String(s || '').replace(/\s+/g, '').replace(/^data:[^;]*;base64$/, ''); })
    .filter(function (s) { return s.length > 100; });   // 빈 값·찌꺼기 제외
  if (list.length > MAX_IMAGES_) throw new Error('이미지는 한 번에 ' + MAX_IMAGES_ + '장까지 보낼 수 있습니다.');
  return list.map(function (data, i) {
    if (data.length > MAX_IMAGE_B64_ && data.indexOf('JVBERi0') !== 0) throw new Error((i + 1) + '번째 이미지가 너무 큽니다. 단축어의 크기 조절 단계를 확인해 주세요.');
    const mediaType = imageMediaType_(data);
    if (!mediaType) throw new Error((i + 1) + '번째 파일 형식을 읽을 수 없습니다. 이미지(JPEG) 또는 PDF만 보낼 수 있습니다.');
    return { mediaType: mediaType, data: data };
  });
}

/** base64 앞부분으로 이미지 형식 판별 (HEIC 등 미지원 형식은 '') */
function imageMediaType_(b64) {
  if (b64.indexOf('/9j/') === 0) return 'image/jpeg';
  if (b64.indexOf('iVBORw0KGgo') === 0) return 'image/png';
  if (b64.indexOf('R0lGOD') === 0) return 'image/gif';
  if (b64.indexOf('UklGR') === 0) return 'image/webp';
  if (b64.indexOf('JVBERi0') === 0) return 'application/pdf';   // PDF는 이미지로 바꾸지 않고 그대로 Claude에 보냄
  return '';
}

function listEvents_(cal) {
  const now = new Date();
  const from = new Date(now.getTime() - EVENT_LOOKBACK_DAYS * 86400000);
  const to = new Date(now.getTime() + EVENT_LOOKAHEAD_DAYS * 86400000);
  return cal.getEvents(from, to).map(function (ev) {
    const allDay = ev.isAllDayEvent();
    return {
      id: ev.getId(),
      title: ev.getTitle(),
      all_day: allDay,
      start: iso_(allDay ? ev.getAllDayStartDate() : ev.getStartTime()),
      end: iso_(allDay ? ev.getAllDayEndDate() : ev.getEndTime()),
      location: ev.getLocation(),
      description: ev.getDescription() || '',
    };
  });
}

const PROMPT_NOTE_CHARS_ = 80;     // Claude에 보내는 기존 일정 메모 길이
const PROMPT_PROPS_CHARS_ = 300;   // Claude에 보내는 기존 일정 [소품] 구역 길이

/**
 * Claude에 보낼 기존 일정 목록을 가볍게 만듦 (입력 토큰 절약). 원본 events는 그대로 둠.
 *  - 긴 구글 id 대신 e1, e2… (idMap으로 되돌림)
 *  - 이번 요청에 접두어가 있으면, 다른 "극장/공연_" 접두어 일정은 뺌 (어차피 수정·취소 대상이 아님)
 *  - 설명은 메모 앞부분 + [소품] 구역만, 빈 필드는 생략
 */
function eventsForPrompt_(events, label) {
  const idMap = {};
  const list = [];
  events.forEach(function (ev) {
    if (label) {
      const m = String(ev.title).replace(/^\[취소\]\s*/, '').match(/^([^_]{1,30}\/[^_]{0,30})_/);
      if (m && m[1] !== label) return;
    }
    const sid = 'e' + (list.length + 1);
    idMap[sid] = ev.id;
    const o = { id: sid, title: ev.title, start: ev.start, end: ev.end };
    if (ev.all_day) o.all_day = true;
    if (ev.location) o.location = ev.location;
    const desc = slimDescription_(ev.description);
    if (desc) o.description = desc;
    list.push(o);
  });
  return { list: list, idMap: idMap };
}

function slimDescription_(desc) {
  desc = String(desc || '');
  const idx = desc.indexOf(PROPS_HEADER_);
  const body = (idx >= 0 ? desc.slice(0, idx) : desc).trim();
  const head = body.length > PROMPT_NOTE_CHARS_ ? body.slice(0, PROMPT_NOTE_CHARS_) + '…' : body;
  const props = idx >= 0 ? desc.slice(idx).trim().slice(0, PROMPT_PROPS_CHARS_) : '';
  return [head, props].filter(Boolean).join('\n');
}

// ---------------------------------------------------------------- apply

const APPLY_DETAIL_MAX_ = 4;   // 이 개수까지만 결과를 한 줄씩 자세히

/** skip: PC 페이지에서 체크를 해제한 항목 번호(0부터). 단축어는 넘기지 않음 */
function handleApply_(token, cfg, user, skip) {
  if (!token) return { ok: true, summary: '반영할 내용이 없습니다. 캘린더는 바뀌지 않았습니다.' };
  const cache = CacheService.getScriptCache();
  const raw = cache.get('pending:' + token);
  const pending = raw && JSON.parse(raw);
  if (!pending || pending.user !== user.code) {
    return { ok: false, summary: '승인 시간(10분)이 지났거나 이미 반영했습니다. 다시 실행해 주세요.' };
  }
  cache.remove('pending:' + token);

  const skipped = {};
  (Array.isArray(skip) ? skip : []).forEach(function (n) { skipped[Number(n)] = true; });
  const chosen = [];
  pending.actions.forEach(function (a, i) { if (!skipped[i]) chosen.push({ a: a, no: i + 1 }); });
  if (pending.latestTs) saveLastTs_(user.stateKey, pending.latestTs);   // 일부를 빼도 이 메시지들은 확인한 것으로 봄
  if (!chosen.length) return { ok: true, summary: '선택한 항목이 없어 캘린더는 바뀌지 않았습니다.' };

  const cal = getCalendar_(user.calendarId);
  const done = { create: 0, update: 0, cancel: 0 };
  const failed = [];
  const lines = chosen.map(function (c) {
    const a = c.a;
    try {
      const msg = applyAction_(cal, a);
      done[a.type] = (done[a.type] || 0) + 1;
      return c.no + '. ✅ ' + msg;
    } catch (err) {
      console.error(err);
      failed.push(String(a.title || a.event_id || '?').slice(0, 14) + ': ' + err.message);
      return c.no + '. ❌ ' + (a.title || a.event_id) + ': ' + err.message;
    }
  });

  // 결과 알림창도 스크롤이 안 되므로, 많으면 개수만 (실패한 것은 따로 보여 줌). PC 페이지(skip 배열 있음)는 전부 보여 줌
  if (lines.length <= APPLY_DETAIL_MAX_ || Array.isArray(skip)) return { ok: true, summary: '캘린더 반영 결과\n' + lines.join('\n') };
  const out = ['캘린더 반영 완료 ✅',
    '새 ' + done.create + ' · 변경 ' + done.update + ' · 취소 ' + done.cancel];
  if (failed.length) {
    out.push('', '❌ 실패 ' + failed.length + '개');
    failed.slice(0, 3).forEach(function (f) { out.push(f); });
    if (failed.length > 3) out.push('…외 ' + (failed.length - 3) + '개');
  }
  return { ok: true, summary: out.join('\n') };
}

// ---------------------------------------------------------------- utils

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function iso_(d) {
  return Utilities.formatDate(d, TZ, "yyyy-MM-dd'T'HH:mm:ssXXX");
}

const WEEKDAYS_ = ['일', '월', '화', '수', '목', '금', '토'];

function fmtDate_(d, withTime) {
  const wd = WEEKDAYS_[Number(Utilities.formatDate(d, TZ, 'u')) % 7];
  return Utilities.formatDate(d, TZ, 'M/d') + '(' + wd + ')' +
    (withTime ? ' ' + Utilities.formatDate(d, TZ, 'HH:mm') : '');
}

function fmtRange_(start, end, allDay) {
  if (!start) return '';
  const s = new Date(start);
  if (allDay) return fmtDate_(s, false) + ' 종일';
  if (!end) return fmtDate_(s, true);
  const e = new Date(end);
  const sameDay = Utilities.formatDate(s, TZ, 'yyyyMMdd') === Utilities.formatDate(e, TZ, 'yyyyMMdd');
  return fmtDate_(s, true) + '~' + (sameDay ? Utilities.formatDate(e, TZ, 'HH:mm') : fmtDate_(e, true));
}

const ACTION_LABEL_ = { create: '새 일정', update: '변경', cancel: '취소' };

/** 항목 하나의 미리보기 줄들 (단축어·PC 페이지 공용) */
function actionLines_(a, i, eventsById) {
  const old = a.event_id && eventsById[a.event_id];
  const lines = [];
  let head = (i + 1) + '. [' + (ACTION_LABEL_[a.type] || a.type) + '] ';
  if (a.type === 'create') {
    head += (a.title || '(제목 없음)') + ' · ' + fmtRange_(a.start, a.end, a.all_day);
  } else {
    head += (old ? old.title : (a.title || a.event_id));
    if (old) head += ' (' + fmtRange_(old.start, old.end, old.all_day) + ')';
  }
  if (a.important) head += '  ❗중요(빨간색)';
  lines.push(head);
  if (a.type === 'update') {
    if (a.title && old && a.title !== old.title) lines.push('   제목 → ' + a.title);
    if (a.start) lines.push('   시간 → ' + fmtRange_(a.start, a.end, a.all_day));
    else if (a.end) lines.push('   끝 시간 → ' + fmtDate_(new Date(a.end), true));
  }
  if (a.location) lines.push('   장소: ' + a.location);
  (a.props || []).forEach(function (p) {
    lines.push('   소품: ' + p.name + ' ' + (p.from ? p.from + '→' : '') + p.to);
  });
  if (a.note) lines.push('   메모: ' + a.note.split('\n').join('\n         '));
  if (a.confidence === 'low') lines.push('   ⚠ 확실하지 않음: "' + (a.source_quote || '') + '"');
  if (a.type !== 'create' && !old) lines.push('   ⚠ 기존 일정을 찾지 못함');
  return lines;
}

function fullSummary_(actions, eventsById) {
  return '이렇게 반영할까요?\n\n' + actions.map(function (a, i) {
    return actionLines_(a, i, eventsById).join('\n');
  }).join('\n');
}

function formatSummary_(actions, eventsById) {
  const full = fullSummary_(actions, eventsById);
  // 단축어 메뉴 창은 설명 글을 스크롤할 수 없어서 길면 반영/취소 버튼이 화면 밖으로 밀려남 → 짧은 목록으로
  const lineCount = full.split('\n').length;
  return full.length <= SUMMARY_MAX_CHARS_ && lineCount <= SUMMARY_MAX_LINES_
    ? full : compactSummary_(actions, eventsById);
}

// 아이폰 글자 크기를 키운 경우 한 줄이 두 줄로 접히므로 넉넉히 짧게 잡음
const SUMMARY_MAX_CHARS_ = 300;
const SUMMARY_MAX_LINES_ = 10;
const COMPACT_MAX_DATES_ = 5;
const COMPACT_MAX_CHANGES_ = 3;

/**
 * 일정이 많을 때: 날짜별 개수만 보여 주고, 기존 일정을 건드리는 변경·취소만 따로 나열.
 * 전체 화면이 15줄 안쪽이 되도록 제한 (넘치면 단축어 메뉴의 반영/취소 버튼이 화면 밖으로 밀려남)
 */
function compactSummary_(actions, eventsById) {
  const cut = function (s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; };
  const count = function (t) { return actions.filter(function (a) { return a.type === t; }).length; };
  const out = ['일정 ' + actions.length + '개를 반영할까요?',
    '새 ' + count('create') + ' · 변경 ' + count('update') + ' · 취소 ' + count('cancel'), ''];

  // 새 일정: 날짜별 개수
  const byDate = {};
  const dates = [];
  actions.forEach(function (a) {
    if (a.type !== 'create' || !a.start) return;
    const d = Utilities.formatDate(parseDate_(a.start), TZ, 'yyyyMMdd');
    if (!byDate[d]) { byDate[d] = { n: 0, label: fmtDate_(parseDate_(a.start), false) }; dates.push(d); }
    byDate[d].n++;
  });
  dates.sort();
  const changes = actions.filter(function (a) { return a.type !== 'create'; });
  const maxDates = changes.length ? COMPACT_MAX_DATES_ : COMPACT_MAX_DATES_ + 3;
  dates.slice(0, maxDates).forEach(function (d) { out.push(byDate[d].label + ' ' + byDate[d].n + '개'); });
  if (dates.length > maxDates) out.push('…외 ' + (dates.length - maxDates) + '일');

  // 변경·취소: 어느 기존 일정인지 꼭 보이게
  if (changes.length) {
    out.push('');
    changes.slice(0, COMPACT_MAX_CHANGES_).forEach(function (a) {
      const old = a.event_id && eventsById[a.event_id];
      out.push('[' + (a.type === 'cancel' ? '취소' : '변경') + '] ' + cut(old ? old.title : (a.title || '?'), 12));
    });
    if (changes.length > COMPACT_MAX_CHANGES_) out.push('…외 ' + (changes.length - COMPACT_MAX_CHANGES_) + '개');
  }

  const flags = [];
  const imp = actions.filter(function (a) { return a.important; }).length;
  const low = actions.filter(function (a) { return a.confidence === 'low'; }).length;
  if (imp) flags.push('❗중요 ' + imp);
  if (low) flags.push('⚠확실치 않음 ' + low);
  if (flags.length) out.push('', flags.join(' · '));
  return out.join('\n');
}

// ---------------------------------------------------------------- 수동 테스트 / 도우미

/**
 * 처음 한 번 실행: 권한 승인 + '카톡테스트' 캘린더를 만들고(이미 있으면 재사용)
 * 이 프로그램이 그 캘린더를 쓰도록 연결
 */
function setup() {
  const name = '카톡테스트';
  const found = CalendarApp.getCalendarsByName(name);
  const cal = found.length ? found[0] : CalendarApp.createCalendar(name, { color: CalendarApp.Color.ORANGE });
  PropertiesService.getScriptProperties().setProperty('CALENDAR_ID', cal.getId());
  UrlFetchApp.fetch('https://api.anthropic.com', { muteHttpExceptions: true });  // 외부 호출 권한 승인용
  console.log('준비 완료! 연결된 캘린더: ' + name + ' (' + cal.getId() + ')');
}

/** 편집기에서 실행: 내 캘린더 목록과 ID를 로그에 출력 */
function listCalendars() {
  CalendarApp.getAllCalendars().forEach(function (c) {
    console.log(c.getName() + '  →  ' + c.getId());
  });
}

/** 편집기에서 실행: 샘플 문장으로 분석 결과(미리보기)를 확인. 캘린더는 바꾸지 않음 */
function testParse() {
  const cfg = getConfig_();
  const sample = '[김실장] [오후 3:10] 11/15 오후 2시 촬영 3시로 변경됐습니다\n' +
                 '[김실장] [오후 3:11] 의자 10개 말고 12개로 부탁드려요\n' +
                 '[박PD] [오후 3:15] 다음주 수요일 10시 사전미팅 잡을게요 (본사 3층)';
  const res = handleParse_(sample, cfg, resolveUser_(cfg.secret, cfg));
  console.log(res.summary);
  console.log('token: ' + res.token);
}

/** 대화 내보내기 중복 방지 기록 초기화 */
function resetLastProcessed() {
  PropertiesService.getScriptProperties().deleteProperty('LAST_TS');
  console.log('초기화 완료');
}
