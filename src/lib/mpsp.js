/**
 * Агрегация МПСП за период (несколько закрытых дней) и детализация по
 * сотрудникам.
 *
 * Дневные снимки МПСП фиксируются в dataset.mpsp.days. Для выбранного периода
 * берутся только дни, по которым есть снимок и данные по выбранной группе
 * (дни без записей не участвуют в среднем). Среднее считается по дням:
 *   - итог и вклад каждого показателя — среднее дневных значений;
 *   - факт показателя — среднее дневных фактических процентов;
 *   - детализация по сотрудникам — средний дневной вклад/недобор FG и CSAT
 *     и значения всех показателей МПСП по каждому сотруднику.
 *
 * FG: цель «не менее 90» (90 включительно) — 100%; 80 <= FG < 90 — 50%;
 * FG < 80 — 0%. CSAT: порог ≥ 4,5 (4,5 включительно).
 */

// Чатовые показатели детализации, по которым открывается список проблемных
// чатов и можно создать «Проработку» (Задачи → Проработки).
const CHAT_DETAIL_KEYS = new Set(['solution', 'iteration', 'reaction', 'resumed', 'iterations', 'escalation']);

const DEFAULT_FG_THRESHOLD = 90;
const DEFAULT_FG_PARTIAL_MIN = 80;
const DEFAULT_FG_PARTIAL_CREDIT = 0.5;
const DEFAULT_CSAT_THRESHOLD = 4.5;

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function validNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function average(values) {
  const list = (values || []).filter((v) => validNumber(v) != null).map(Number);
  if (!list.length) return null;
  return list.reduce((sum, v) => sum + v, 0) / list.length;
}

function fmtPct(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return round1(value).toFixed(1).replace('.', ',');
}

function fmtScore(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const rounded = round1(value);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace('.', ',');
}

/** Коэффициент FG: >= 90 → 1, 80–90 → 0,5, < 80 → 0 (нет оценки → null). */
export function fgCoefficient(value, threshold = DEFAULT_FG_THRESHOLD, partialMin = DEFAULT_FG_PARTIAL_MIN) {
  const n = validNumber(value);
  if (n == null) return null;
  if (n >= threshold) return 1;
  if (n >= partialMin) return DEFAULT_FG_PARTIAL_CREDIT;
  return 0;
}

export function fgStatusOf(value, threshold = DEFAULT_FG_THRESHOLD, partialMin = DEFAULT_FG_PARTIAL_MIN) {
  const coeff = fgCoefficient(value, threshold, partialMin);
  if (coeff == null) return null;
  if (coeff >= 1) return 'met';
  return coeff > 0 ? 'partial' : 'below';
}

/** Средний МПСП по массиву дневных срезов [{ day, snap, scope }]. */
export function averageMpspScopes(dayScopes = []) {
  const scopes = (dayScopes || []).filter((item) => (
    item && item.scope && Array.isArray(item.scope.indicators) && item.scope.indicators.length
  ));
  if (!scopes.length) return null;

  const daysCount = scopes.length;
  const baseIndicators = scopes[0].scope.indicators;
  const indicators = baseIndicators.map((base) => {
    const defs = scopes
      .map((item) => (item.scope.indicators || []).find((ind) => ind.key === base.key))
      .filter(Boolean);
    if (!defs.length) return { ...base };

    const weight = Number(base.weight) || 0;
    const earnedExactRaw = defs.reduce(
      (sum, ind) => sum + (Number(ind.earnedExact) || Number(ind.earned) || 0),
      0,
    ) / defs.length;
    const achievement = defs.reduce(
      (sum, ind) => sum + (Number(ind.achievement) || 0),
      0,
    ) / defs.length;
    const withActual = defs.filter((ind) => validNumber(ind.actualPct) != null);
    const actualPct = withActual.length
      ? withActual.reduce((sum, ind) => sum + Number(ind.actualPct), 0) / withActual.length
      : null;
    const countAvg = defs.reduce((sum, ind) => sum + (Number(ind.count) || 0), 0) / defs.length;
    const metAvg = defs.reduce((sum, ind) => sum + (Number(ind.met) || 0), 0) / defs.length;
    const partialAvg = defs.reduce((sum, ind) => sum + (Number(ind.partial) || 0), 0) / defs.length;
    const belowAvg = defs.reduce((sum, ind) => sum + (Number(ind.below) || 0), 0) / defs.length;

    const partialRounded = Math.round(partialAvg);
    const belowRounded = Math.round(belowAvg);
    let detailLabel = base.detailLabel;
    if (daysCount > 1) {
      const prefix = `среднее за ${daysCount} дн. · `;
      const metRounded = Math.round(metAvg);
      const countRounded = Math.round(countAvg);
      switch (base.key) {
        case 'solution':
        case 'iteration':
        case 'reaction':
        case 'iterations':
          detailLabel = `${prefix}${metRounded} из ${countRounded} сессий`;
          break;
        case 'resumed':
        case 'escalation':
          detailLabel = `${prefix}${metRounded} из ${countRounded} уник.чатов`;
          break;
        case 'fg':
          detailLabel = `${prefix}${metRounded} из ${countRounded} сотрудников с FG ≥ ${base.threshold ?? DEFAULT_FG_THRESHOLD}`
            + (partialRounded ? `, ещё ${partialRounded} с FG ${base.partialMin ?? DEFAULT_FG_PARTIAL_MIN}–${base.threshold ?? DEFAULT_FG_THRESHOLD} (50%)` : '');
          break;
        case 'csat':
          detailLabel = `${prefix}${metRounded} из ${countRounded} сотрудников`;
          break;
        default:
          detailLabel = `среднее за ${daysCount} дн.`;
      }
    }

    return {
      ...base,
      factLabel: actualPct == null
        ? '—'
        : `${round1(actualPct).toFixed(1).replace('.', ',')}%`,
      detailLabel,
      actualPct: actualPct == null ? null : round2(actualPct),
      achievement,
      achievementPct: round2(achievement * 100),
      earnedExact: Math.round(earnedExactRaw * 1000) / 1000,
      earned: round1(earnedExactRaw),
      count: daysCount === 1 ? defs[0].count : Math.round(countAvg),
      met: daysCount === 1 ? defs[0].met : Math.round(metAvg),
      ...(base.key === 'fg' ? {
        partial: daysCount === 1 ? (defs[0].partial ?? 0) : partialRounded,
        below: daysCount === 1 ? (defs[0].below ?? 0) : belowRounded,
      } : {}),
      averagedDays: daysCount,
      weight,
    };
  });

  const totalExact = indicators.reduce((sum, ind) => sum + ind.earnedExact, 0);
  const latest = scopes[scopes.length - 1];
  return {
    indicators,
    total: round1(totalExact),
    totalExact: Math.round(totalExact * 1000) / 1000,
    daysCount,
    startDay: scopes[0].day,
    endDay: latest.day,
    days: scopes.map((item) => item.day),
    kpi: latest.scope.kpi || latest.snap?.kpi || null,
    hasData: true,
    averaged: daysCount > 1,
  };
}

function emptyIndicatorCell(def, kind) {
  return {
    key: def.key,
    title: def.title,
    weight: def.weight,
    targetLabel: def.targetLabel,
    valueText: '—',
    detailLabel: 'нет данных',
    actualPct: null,
    achievementPct: null,
    tone: 'empty',
    problem: false,
    clickable: false,
    kind,
  };
}

/**
 * Строит строки детализации по сотрудникам за период:
 *   - все показатели МПСП (чатовые — по таймингам сотрудника, FG и CSAT — из KPI);
 *   - средний дневной вклад/недобор FG и CSAT в итог МПСП;
 *   - FG с частичным зачётом 80–90 (50%) и признак проблемности для FG/CSAT,
 *     по которому UI открывает перечень проблемных аудитов/чатов.
 */
export function buildMpspDetailRows(dayScopes = []) {
  const scopes = (dayScopes || []).filter((item) => (
    item && item.scope && Array.isArray(item.scope.indicators)
  ));
  const totalDays = scopes.length;
  const emptyThresholds = {
    fg: DEFAULT_FG_THRESHOLD,
    fgPartialMin: DEFAULT_FG_PARTIAL_MIN,
    csat: DEFAULT_CSAT_THRESHOLD,
  };
  if (!totalDays) {
    return {
      rows: [], negativeRows: [], totalLoss: 0,
      thresholds: emptyThresholds, indicatorDefs: [], daysCount: 0,
    };
  }

  let fgThreshold = DEFAULT_FG_THRESHOLD;
  let fgPartialMin = DEFAULT_FG_PARTIAL_MIN;
  let csatThreshold = DEFAULT_CSAT_THRESHOLD;
  const byEmployee = new Map();
  let indicatorDefs = [];

  for (const { day, scope } of scopes) {
    const indicators = scope.indicators || [];
    if (!indicatorDefs.length) {
      indicatorDefs = indicators.map((ind) => ({
        key: ind.key,
        title: ind.title,
        weight: ind.weight,
        targetLabel: ind.targetLabel,
        scoring: ind.scoring || null,
        ...(ind.target != null ? { target: Number(ind.target) } : {}),
        ...(ind.targetPct != null ? { targetPct: Number(ind.targetPct) } : {}),
      }));
    }
    const fgInd = indicators.find((ind) => ind.key === 'fg') || null;
    const csatInd = indicators.find((ind) => ind.key === 'csat') || null;
    const fgWeight = Number(fgInd?.weight) || 0;
    const csatWeight = Number(csatInd?.weight) || 0;
    const fgCount = Number(fgInd?.count) || 0;
    const csatCount = Number(csatInd?.count) || 0;
    fgThreshold = Number(scope.kpi?.stats?.fg?.threshold ?? fgInd?.threshold ?? fgThreshold);
    fgPartialMin = Number(scope.kpi?.stats?.fg?.partialMin ?? fgInd?.partialMin ?? fgPartialMin);
    csatThreshold = Number(scope.kpi?.stats?.csat?.threshold ?? csatInd?.threshold ?? csatThreshold);

    // Сотрудники с данными KPI за день; для снимков v4 — scope.employees,
    // для старых/неполных данных — fallback на KPI-сотрудников скоупа.
    const scopeEmployees = Array.isArray(scope.employees) && scope.employees.length
      ? scope.employees
      : (scope.kpi?.employees || []).map((emp) => ({
        id: emp.id,
        name: emp.name,
        groupName: emp.groupName || null,
        fg: emp.fg,
        csat: emp.csat,
        chat: null,
      }));

    for (const emp of scopeEmployees) {
      const fg = validNumber(emp.fg);
      const csat = validNumber(emp.csat);

      const key = emp.id != null ? `id:${emp.id}` : `name:${emp.name}`;
      let entry = byEmployee.get(key);
      if (!entry) {
        entry = {
          id: emp.id,
          name: emp.name,
          groupName: emp.groupName || null,
          fgValues: [],
          csatValues: [],
          lossSum: 0,
          earnedSum: 0,
          daysWithScores: 0,
          perIndicator: new Map(),
          problemChats: {},
          seenProblemChats: new Set(),
        };
        byEmployee.set(key, entry);
      }
      if (!entry.groupName && emp.groupName) entry.groupName = emp.groupName;
      if (fg != null) entry.fgValues.push(fg);
      if (csat != null) entry.csatValues.push(csat);

      // Проблемные чаты сотрудника по чатовым показателям (накапливаем по
      // дням периода; дубли одного чата/сегмента за день не повторяем).
      const problemChats = emp.chat?.problemChats;
      if (problemChats && typeof problemChats === 'object') {
        for (const [chatKey, list] of Object.entries(problemChats)) {
          if (!Array.isArray(list) || !list.length) continue;
          for (const chat of list) {
            const chatId = String(chat?.chatId || '');
            if (!chatId) continue;
            const chatDay = chat?.day || day || null;
            const dedupe = `${chatKey}|${chatDay || ''}|${chatId}|${chat?.timingKey || ''}|${chat?.segment ?? ''}`;
            if (entry.seenProblemChats.has(dedupe)) continue;
            entry.seenProblemChats.add(dedupe);
            if (!entry.problemChats[chatKey]) entry.problemChats[chatKey] = [];
            entry.problemChats[chatKey].push({ ...chat, day: chatDay });
          }
        }
      }

      // Чатовые показатели сотрудника за день: count/met по каждому ключу.
      for (const def of indicators) {
        if (def.key === 'fg' || def.key === 'csat') continue;
        const metric = emp.chat?.metrics?.[def.key];
        const count = Number(metric?.count) || 0;
        const met = Number(metric?.met) || 0;
        if (count <= 0) continue;
        const actual = Math.max(0, Math.min(1, met / count));
        let achievement = actual;
        if (def.scoring === 'target_ratio') {
          // Цель «не более X%» (меньше — лучше): при факте ≤ цели — 100%,
          // при превышении — пропорциональное снижение цель / факт.
          const fallbackTargetPct = def.key === 'resumed' ? 10 : 5;
          const targetRatio = (Number(def.targetPct) || fallbackTargetPct) / 100;
          achievement = actual <= targetRatio ? 1 : Math.min(1, targetRatio / Math.max(actual, 1e-9));
        }
        let cell = entry.perIndicator.get(def.key);
        if (!cell) {
          cell = { counts: [], mets: [], actuals: [], achievements: [], values: [] };
          entry.perIndicator.set(def.key, cell);
        }
        cell.counts.push(Number(metric?.count) || 0);
        cell.mets.push(met);
        cell.actuals.push(actual * 100);
        cell.achievements.push(achievement);
      }

      // FG и CSAT за день.
      const fgCell = entry.perIndicator.get('fg');
      if (fg != null) {
        const coeff = fgCoefficient(fg, fgThreshold, fgPartialMin);
        const cell = fgCell || { counts: [], mets: [], actuals: [], achievements: [], values: [] };
        cell.values.push(fg);
        cell.achievements.push(coeff);
        if (!fgCell) entry.perIndicator.set('fg', cell);
      }
      const csatCell = entry.perIndicator.get('csat');
      if (csat != null) {
        const coeff = csat >= csatThreshold ? 1 : 0;
        const cell = csatCell || { counts: [], mets: [], actuals: [], achievements: [], values: [] };
        cell.values.push(csat);
        cell.achievements.push(coeff);
        if (!csatCell) entry.perIndicator.set('csat', cell);
      }

      const csatMetDay = csat != null && csat >= csatThreshold;
      const fgCoeffDay = fg == null ? 0 : fgCoefficient(fg, fgThreshold, fgPartialMin);
      const fgEarned = fgCount > 0 ? (fgWeight / fgCount) * fgCoeffDay : 0;
      const fgPotential = fg != null && fgCount > 0 ? fgWeight / fgCount : 0;
      const csatEarned = csatMetDay && csatCount > 0 ? csatWeight / csatCount : 0;
      const csatPotential = csat != null && csatCount > 0 ? csatWeight / csatCount : 0;
      entry.lossSum += Math.max(0, (fgPotential - fgEarned) + (csatPotential - csatEarned));
      entry.earnedSum += fgEarned + csatEarned;
      if (fg != null || csat != null) entry.daysWithScores += 1;
    }
  }

  const rows = [...byEmployee.values()]
    .map((entry) => {
      const fg = average(entry.fgValues);
      const csat = average(entry.csatValues);
      const fgStatus = fgStatusOf(fg, fgThreshold, fgPartialMin);
      const loss = entry.lossSum / totalDays;
      const earned = entry.earnedSum / totalDays;
      const fgProblem = fg != null && fg < fgThreshold;
      const csatProblem = csat != null && csat < csatThreshold;

      const indicators = indicatorDefs.map((def) => {
        const isChatKey = CHAT_DETAIL_KEYS.has(def.key);
        const kind = def.key === 'fg' || def.key === 'csat' || isChatKey ? def.key : null;
        const cell = entry.perIndicator.get(def.key);
        if (!cell || !cell.achievements.length) return emptyIndicatorCell(def, kind);

        const achievementAvg = average(cell.achievements) ?? 0;
        const achievementPct = round2(achievementAvg * 100);

        if (def.key === 'fg') {
          const valueRaw = average(cell.values);
          const status = fgStatusOf(valueRaw, fgThreshold, fgPartialMin);
          const tone = status === 'met' ? 'good' : status === 'partial' ? 'warn' : 'bad';
          const partialNote = status === 'partial' ? ' · 80–90 — зачёт 50%' : '';
          return {
            key: def.key,
            title: def.title,
            weight: def.weight,
            targetLabel: def.targetLabel,
            valueRaw,
            valueText: fmtScore(valueRaw),
            detailLabel: `цель ≥ ${fgThreshold}${partialNote}`,
            actualPct: valueRaw,
            achievementPct,
            tone,
            problem: fgProblem,
            clickable: fgProblem,
            kind,
          };
        }

        if (def.key === 'csat') {
          const valueRaw = average(cell.values);
          const met = valueRaw != null && valueRaw >= csatThreshold;
          return {
            key: def.key,
            title: def.title,
            weight: def.weight,
            targetLabel: def.targetLabel,
            valueRaw,
            valueText: fmtScore(valueRaw),
            detailLabel: `цель ≥ ${fmtScore(csatThreshold)}`,
            actualPct: valueRaw,
            achievementPct,
            tone: met ? 'good' : 'bad',
            problem: csatProblem,
            clickable: csatProblem,
            kind,
          };
        }

        const countAvg = average(cell.counts) ?? 0;
        const metAvg = average(cell.mets) ?? 0;
        const actualAvg = average(cell.actuals) ?? 0;
        const problem = achievementAvg < 0.999;
        const tone = achievementAvg >= 0.999 ? 'good' : achievementAvg > 0 ? 'warn' : 'bad';
        const detailLabel = def.scoring === 'target_ratio'
          ? `${Math.round(metAvg)} из ${Math.round(countAvg)} уник.чатов`
          : `${Math.round(metAvg)} из ${Math.round(countAvg)} сессий`;
        return {
          key: def.key,
          title: def.title,
          weight: def.weight,
          targetLabel: def.targetLabel,
          valueRaw: round2(actualAvg),
          valueText: `${fmtPct(actualAvg)}%`,
          detailLabel,
          actualPct: round2(actualAvg),
          achievementPct,
          tone,
          problem,
          clickable: isChatKey && problem,
          kind: isChatKey ? def.key : null,
        };
      });

      const problemCount = indicators.filter((ind) => ind.problem).length;
      return {
        id: entry.id,
        name: entry.name,
        groupName: entry.groupName,
        fg,
        csat,
        fgStatus,
        fgMet: fg == null ? null : fgStatus === 'met',
        fgProblem,
        csatMet: csat == null ? null : csat >= csatThreshold,
        csatProblem,
        loss,
        earned,
        problemCount,
        hasScores: entry.fgValues.length > 0 || entry.csatValues.length > 0,
        hasChatData: indicators.some((ind) => (
          ind.key !== 'fg' && ind.key !== 'csat' && ind.tone !== 'empty'
        )),
        daysWithScores: entry.daysWithScores,
        indicators,
        problemChats: entry.problemChats,
      };
    })
    // Сначала сотрудники с чатовыми показателями за период (чтобы данные по
    // таймингам были видны сразу), затем — по снижению итога и числу проблемных
    // показателей. Сотрудники только с FG/CSAT остаются ниже с «—» по чатам.
    .sort((a, b) => {
      const aHasChat = a.hasChatData ? 1 : 0;
      const bHasChat = b.hasChatData ? 1 : 0;
      if (aHasChat !== bHasChat) return bHasChat - aHasChat;
      const aFailed = a.loss > 0.0005 ? 1 : 0;
      const bFailed = b.loss > 0.0005 ? 1 : 0;
      return (
        bFailed - aFailed
        || b.loss - a.loss
        || b.problemCount - a.problemCount
        || b.earned - a.earned
        || String(a.name).localeCompare(String(b.name), 'ru')
      );
    });

  const negativeRows = rows.filter((row) => row.loss > 0.0005);
  const totalLoss = negativeRows.reduce((sum, row) => sum + row.loss, 0);
  return {
    rows,
    negativeRows,
    totalLoss,
    thresholds: { fg: fgThreshold, fgPartialMin, csat: csatThreshold },
    indicatorDefs,
    daysCount: totalDays,
  };
}
