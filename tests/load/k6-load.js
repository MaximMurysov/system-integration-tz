import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://web:8080';
const ORIGIN_HEADER = __ENV.ORIGIN_HEADER || 'http://127.0.0.1:15173';
const LOAD_PASSWORD = __ENV.LOAD_USER_PASSWORD;
const RAMP_DURATION = __ENV.LOAD_RAMP_DURATION || '15s';
const STEADY_DURATION = __ENV.LOAD_STEADY_DURATION || '90s';
const SUMMARY_PATH = __ENV.SUMMARY_PATH || '/results/summary.json';

const tasksListMs = new Trend('si_tasks_list_ms', true);
const tasksDetailMs = new Trend('si_tasks_detail_ms', true);
const tasksCreateMs = new Trend('si_tasks_create_ms', true);
const tasksIdempotentMs = new Trend('si_tasks_idempotent_ms', true);
const incidentsListMs = new Trend('si_incidents_list_ms', true);
const emulatorStateMs = new Trend('si_emulator_state_ms', true);

const uniqueCreated = new Counter('si_unique_tasks_created');
const idempotentReplays = new Counter('si_idempotent_replays');
const unexpectedErrors = new Counter('si_unexpected_errors');
const status2xx = new Counter('si_status_2xx');
const status4xx = new Counter('si_status_4xx');
const status5xx = new Counter('si_status_5xx');

function trackStatus(res) {
  if (res.status >= 200 && res.status < 300) status2xx.add(1);
  else if (res.status >= 400 && res.status < 500) status4xx.add(1);
  else status5xx.add(1);
}

export const options = {
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    load_20_vu: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: RAMP_DURATION, target: 20 },
        { duration: STEADY_DURATION, target: 20 },
        { duration: RAMP_DURATION, target: 0 },
      ],
      gracefulRampDown: '5s',
    },
  },
};

function uuidv4() {
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 36; i += 1) {
    if (i === 8 || i === 13 || i === 18 || i === 23) out += '-';
    else if (i === 14) out += '4';
    else if (i === 19) out += hex[(Math.floor(Math.random() * 16) & 0x3) | 0x8];
    else out += hex[Math.floor(Math.random() * 16)];
  }
  return out;
}

function loginUser(login) {
  const res = http.post(
    `${BASE_URL}/api/auth/login`,
    JSON.stringify({ login, password: LOAD_PASSWORD }),
    {
      jar: new http.CookieJar(),
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN_HEADER,
      },
      tags: { endpoint: 'auth_login' },
    },
  );
  if (res.status !== 200) {
    throw new Error(`Setup login failed for ${login}: HTTP ${res.status}`);
  }
  const cookieJar = res.cookies.si_session;
  const sessionCookie = cookieJar && cookieJar[0] ? cookieJar[0].value : '';
  const body = res.json();
  if (!sessionCookie || !body.csrfToken || !body.user) {
    throw new Error(`Missing session cookie/csrf for ${login}`);
  }
  return {
    login,
    role: body.user.role,
    sessionValue: sessionCookie,
    csrfToken: body.csrfToken,
  };
}

function authParams(user, extraHeaders = {}, tags = {}) {
  return {
    jar: new http.CookieJar(),
    cookies: { si_session: user.sessionValue },
    headers: {
      'X-Expected-Role': user.role,
      'X-Expected-Session': user.csrfToken,
      ...extraHeaders,
    },
    tags,
  };
}

export function setup() {
  const initiators = [];
  for (let i = 1; i <= 16; i += 1) {
    initiators.push(loginUser(`load-init-${String(i).padStart(2, '0')}`));
    sleep(0.2);
  }
  const operators = [];
  for (let i = 1; i <= 4; i += 1) {
    operators.push(loginUser(`load-op-${String(i).padStart(2, '0')}`));
    sleep(0.2);
  }

  const sampleTasksByInitiator = initiators.map((u) => {
    const r = http.get(
      `${BASE_URL}/api/tasks?page=1&pageSize=10`,
      authParams(u),
    );
    return r.status === 200 ? r.json().items.map((t) => t.id) : [];
  });

  const incRes = http.get(
    `${BASE_URL}/api/operator/incidents?page=1&pageSize=20`,
    authParams(operators[0]),
  );
  const sampleIncidentIds =
    incRes.status === 200 ? incRes.json().items.map((t) => t.taskId) : [];

  return { initiators, operators, sampleTasksByInitiator, sampleIncidentIds };
}

const vuLastCreated = {};
const SEARCH_TERMS = ['payment', 'invoice', 'shipment', 'order', 'settlement'];

function runInitiator(data, idx) {
  const user = data.initiators[idx];
  const sampleIds = data.sampleTasksByInitiator[idx];
  const roll = Math.random();

  if (roll < 0.55) {
    const page = Math.floor(Math.random() * 5) + 1;
    const useSearch = Math.random() < 0.4;
    const q = useSearch
      ? `page=${page}&pageSize=20&search=${SEARCH_TERMS[page % SEARCH_TERMS.length]}`
      : `page=${page}&pageSize=20&executionStatus=SUCCEEDED`;
    const res = http.get(
      `${BASE_URL}/api/tasks?${q}`,
      authParams(user, {}, { endpoint: 'tasks_list' }),
    );
    trackStatus(res);
    tasksListMs.add(res.timings.duration);
    if (!check(res, { 'tasks list 200': (r) => r.status === 200 })) {
      unexpectedErrors.add(1);
    }
  } else if (roll < 0.8 && sampleIds.length > 0) {
    const id = sampleIds[Math.floor(Math.random() * sampleIds.length)];
    const r1 = http.get(
      `${BASE_URL}/api/tasks/${id}`,
      authParams(user, {}, { endpoint: 'tasks_detail' }),
    );
    const r2 = http.get(
      `${BASE_URL}/api/tasks/${id}/history`,
      authParams(user, {}, { endpoint: 'tasks_detail' }),
    );
    const r3 = http.get(
      `${BASE_URL}/api/tasks/${id}/attempts`,
      authParams(user, {}, { endpoint: 'tasks_detail' }),
    );
    trackStatus(r1);
    trackStatus(r2);
    trackStatus(r3);
    tasksDetailMs.add(
      r1.timings.duration + r2.timings.duration + r3.timings.duration,
    );
    if (r1.status !== 200 || r2.status !== 200 || r3.status !== 200) {
      unexpectedErrors.add(1);
    }
  } else if (roll < 0.95 || !vuLastCreated[__VU]) {
    const key = uuidv4();
    const payload = {
      title: `Load live VU${__VU} ${key.slice(0, 8)}`,
      description: `Created during 20 VU k6 load run`,
    };
    const res = http.post(
      `${BASE_URL}/api/tasks`,
      JSON.stringify(payload),
      authParams(
        user,
        {
          'Content-Type': 'application/json',
          Origin: ORIGIN_HEADER,
          'X-CSRF-Token': user.csrfToken,
          'X-Expected-Role': 'INITIATOR',
          'X-Expected-Session': user.csrfToken,
          'Idempotency-Key': key,
        },
        { endpoint: 'tasks_create' },
      ),
    );
    trackStatus(res);
    tasksCreateMs.add(res.timings.duration);
    if (check(res, { 'task create 201': (r) => r.status === 201 })) {
      uniqueCreated.add(1);
      vuLastCreated[__VU] = { key, payload };
    } else {
      unexpectedErrors.add(1);
    }
  } else {
    const prev = vuLastCreated[__VU];
    const res = http.post(
      `${BASE_URL}/api/tasks`,
      JSON.stringify(prev.payload),
      authParams(
        user,
        {
          'Content-Type': 'application/json',
          Origin: ORIGIN_HEADER,
          'X-CSRF-Token': user.csrfToken,
          'X-Expected-Role': 'INITIATOR',
          'X-Expected-Session': user.csrfToken,
          'Idempotency-Key': prev.key,
        },
        { endpoint: 'tasks_idempotent' },
      ),
    );
    trackStatus(res);
    tasksIdempotentMs.add(res.timings.duration);
    if (check(res, { 'task idempotent 200': (r) => r.status === 200 })) {
      idempotentReplays.add(1);
    } else {
      unexpectedErrors.add(1);
    }
  }
}

function runOperator(data, idx) {
  const user = data.operators[idx];
  const roll = Math.random();

  if (roll < 0.5) {
    const page = Math.floor(Math.random() * 5) + 1;
    const term = SEARCH_TERMS[page % SEARCH_TERMS.length];
    const res = http.get(
      `${BASE_URL}/api/tasks?page=${page}&pageSize=20&search=${term}`,
      authParams(user, {}, { endpoint: 'tasks_list' }),
    );
    trackStatus(res);
    tasksListMs.add(res.timings.duration);
    if (!check(res, { 'op tasks list 200': (r) => r.status === 200 })) {
      unexpectedErrors.add(1);
    }
  } else if (roll < 0.85) {
    const res = http.get(
      `${BASE_URL}/api/operator/incidents?page=1&pageSize=20`,
      authParams(user, {}, { endpoint: 'incidents_list' }),
    );
    trackStatus(res);
    incidentsListMs.add(res.timings.duration);
    if (res.status !== 200) unexpectedErrors.add(1);
    if (data.sampleIncidentIds.length > 0) {
      const id =
        data.sampleIncidentIds[
          Math.floor(Math.random() * data.sampleIncidentIds.length)
        ];
      const detail = http.get(
        `${BASE_URL}/api/operator/incidents/${id}`,
        authParams(user, {}, { endpoint: 'incidents_detail' }),
      );
      trackStatus(detail);
      if (detail.status !== 200) unexpectedErrors.add(1);
    }
  } else {
    const res = http.get(
      `${BASE_URL}/api/operator/emulator/state`,
      authParams(user, {}, { endpoint: 'emulator_state' }),
    );
    trackStatus(res);
    emulatorStateMs.add(res.timings.duration);
    if (!check(res, { 'emulator state 200': (r) => r.status === 200 })) {
      unexpectedErrors.add(1);
    }
  }
}

export default function (data) {
  const vuIndex = (__VU - 1) % 20;
  if (vuIndex < 16) {
    runInitiator(data, vuIndex);
  } else {
    runOperator(data, vuIndex - 16);
  }
  sleep(0.15 + Math.random() * 0.25);
}

export function handleSummary(data) {
  const pick = (name) => {
    const m = data.metrics[name];
    if (!m || !m.values) return null;
    return {
      count: m.values.count ?? null,
      rate: m.values.rate ?? null,
      avg: m.values.avg ?? null,
      p50: m.values.med ?? null,
      p95: m.values['p(95)'] ?? null,
      p99: m.values['p(99)'] ?? null,
      max: m.values.max ?? null,
    };
  };
  const summary = {
    http_reqs: pick('http_reqs'),
    http_req_duration: pick('http_req_duration'),
    http_req_failed: data.metrics.http_req_failed?.values ?? null,
    si_tasks_list_ms: pick('si_tasks_list_ms'),
    si_tasks_detail_ms: pick('si_tasks_detail_ms'),
    si_tasks_create_ms: pick('si_tasks_create_ms'),
    si_tasks_idempotent_ms: pick('si_tasks_idempotent_ms'),
    si_incidents_list_ms: pick('si_incidents_list_ms'),
    si_emulator_state_ms: pick('si_emulator_state_ms'),
    si_unique_tasks_created:
      data.metrics.si_unique_tasks_created?.values?.count ?? 0,
    si_idempotent_replays:
      data.metrics.si_idempotent_replays?.values?.count ?? 0,
    si_unexpected_errors: data.metrics.si_unexpected_errors?.values?.count ?? 0,
    si_status_2xx: data.metrics.si_status_2xx?.values?.count ?? 0,
    si_status_4xx: data.metrics.si_status_4xx?.values?.count ?? 0,
    si_status_5xx: data.metrics.si_status_5xx?.values?.count ?? 0,
  };
  return {
    [SUMMARY_PATH]: JSON.stringify(summary, null, 2),
  };
}
