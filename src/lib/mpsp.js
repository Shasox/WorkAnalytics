/**
 * Агрегация МПСП за период (несколько закрытых дней).
 *
 * Дневные снимки МПСП фиксируются в dataset.mpsp.days. Для выбранного периода
 * берутся только дни, по которым есть снимок и данные по выбранной группе
 * (дни без записей не участвуют в среднем). Среднее считается по дням:
 *   - итог и вклад каждого показателя — среднее дневных значений;
 *   - факт показателя — среднее дневных фактических процентов;
 *   - детализация по сотрудникам — средний дневной вклад/недобор.
 */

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
          detailLabel = `${prefix}${metRounded} из ${countRounded} сессий ${base.targetLabel}`;
          break;
        case 'resumed':
        case 'escalation':
          detailLabel = `${prefix}${metRounded} из ${countRounded} поступивших уникальных чатов`;
          break;
        case 'fg':
        case 'csat':
          detailLabel = `${prefix}${metRounded} из ${countRounded} сотрудников с ${base.key === 'fg' ? 'FG > 90' : 'CSAT > 4,5'}`;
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

/**
 * Детализация по сотрудникам за период: средний дневной вклад/недобор по FG и
 * CSAT, средние значения оценок. Для одного дня результат совпадает с прежним
 * расчётом по снимку.
 */
export function buildMpspDetailRows(dayScopes = []) {
  const scopes = (dayScopes || []).filter((item) => (
    item && item.scope && Array.isArray(item.scope.indicators)
  ));
  const totalDays = scopes.length;
  if (!totalDays) {
    return {
      rows: [], negativeRows: [], totalLoss: 0,
      thresholds: { fg: 90, csat: 4.5 }, daysCount: 0,
    };
  }

  let fgThreshold = 90;
  let csatThreshold = 4.5;
  const byEmployee = new Map();

  for (const { scope } of scopes) {
    const indicators = scope.indicators || [];
    const fgInd = indicators.find((ind) => ind.key === 'fg') || null;
    const csatInd = indicators.find((ind) => ind.key === 'csat') || null;
    const fgWeight = Number(fgInd?.weight) || 0;
    const csatWeight = Number(csatInd?.weight) || 0;
    const fgCount = Number(fgInd?.count) || 0;
    const csatCount = Number(csatInd?.count) || 0;
    fgThreshold = Number(scope.kpi?.stats?.fg?.threshold ?? fgThreshold);
    csatThreshold = Number(scope.kpi?.stats?.csat?.threshold ?? csatThreshold);

    for (const emp of scope.kpi?.employees || []) {
      const key = emp.id != null ? `id:${emp.id}` : `name:${emp.name}`;
      let entry = byEmployee.get(key);
      if (!entry) {
        entry = {
          id: emp.id,
          name: emp.name,
          fgValues: [],
          csatValues: [],
          lossSum: 0,
          earnedSum: 0,
          daysWithScores: 0,
        };
        byEmployee.set(key, entry);
      }
      const fg = validNumber(emp.fg);
      const csat = validNumber(emp.csat);
      if (fg != null) entry.fgValues.push(fg);
      if (csat != null) entry.csatValues.push(csat);

      const fgMet = fg == null ? null : fg > fgThreshold;
      const csatMet = csat == null ? null : csat > csatThreshold;
      const fgEarned = fgMet && fgCount > 0 ? fgWeight / fgCount : 0;
      const fgPotential = fg != null && fgCount > 0 ? fgWeight / fgCount : 0;
      const csatEarned = csatMet && csatCount > 0 ? csatWeight / csatCount : 0;
      const csatPotential = csat != null && csatCount > 0 ? csatWeight / csatCount : 0;

      entry.lossSum += Math.max(0, (fgPotential - fgEarned) + (csatPotential - csatEarned));
      entry.earnedSum += fgEarned + csatEarned;
      if (fg != null || csat != null) entry.daysWithScores += 1;
    }
  }

  const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
  const rows = [...byEmployee.values()]
    .map((entry) => {
      const fg = avg(entry.fgValues);
      const csat = avg(entry.csatValues);
      const loss = entry.lossSum / totalDays;
      const earned = entry.earnedSum / totalDays;
      return {
        id: entry.id,
        name: entry.name,
        fg,
        csat,
        fgMet: fg == null ? null : fg > fgThreshold,
        csatMet: csat == null ? null : csat > csatThreshold,
        loss,
        earned,
        hasScores: entry.fgValues.length > 0 || entry.csatValues.length > 0,
        daysWithScores: entry.daysWithScores,
      };
    })
    .sort((a, b) => (
      b.loss - a.loss
      || b.earned - a.earned
      || String(a.name).localeCompare(String(b.name), 'ru')
    ));

  const negativeRows = rows.filter((row) => row.loss > 0.0005);
  const totalLoss = negativeRows.reduce((sum, row) => sum + row.loss, 0);
  return {
    rows,
    negativeRows,
    totalLoss,
    thresholds: { fg: fgThreshold, csat: csatThreshold },
    daysCount: totalDays,
  };
}
