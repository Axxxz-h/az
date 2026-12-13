import { createHash } from 'node:crypto';

export function contentHash(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

const MAX_DIFF_LINES = 4000; // LCS is O(n*m); beyond this we report counts only
const MAX_REPORTED_LINES = 200;

/**
 * Line-level diff via LCS dynamic programming with a size guard.
 * Returns { changed, addedLines, removedLines, addedCount, removedCount, truncated }
 */
export function diffLines(beforeText, afterText) {
    if (beforeText === afterText) {
        return { changed: false, addedLines: [], removedLines: [], addedCount: 0, removedCount: 0, truncated: false };
    }
    const before = beforeText ? beforeText.split('\n') : [];
    const after = afterText ? afterText.split('\n') : [];

    if (before.length > MAX_DIFF_LINES || after.length > MAX_DIFF_LINES) {
        // Fallback: multiset difference, no ordering. Still honest counts.
        const counts = new Map();
        for (const l of before) counts.set(l, (counts.get(l) || 0) + 1);
        const added = [];
        for (const l of after) {
            if (counts.get(l) > 0) counts.set(l, counts.get(l) - 1);
            else added.push(l);
        }
        const removed = [];
        for (const [l, c] of counts) for (let i = 0; i < c; i++) removed.push(l);
        return {
            changed: true,
            addedLines: added.slice(0, MAX_REPORTED_LINES),
            removedLines: removed.slice(0, MAX_REPORTED_LINES),
            addedCount: added.length,
            removedCount: removed.length,
            truncated: added.length > MAX_REPORTED_LINES || removed.length > MAX_REPORTED_LINES,
        };
    }

    // LCS lengths table (Uint32 to keep memory sane at 4000x4000).
    const n = before.length;
    const m = after.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] = before[i] === after[j]
                ? dp[i + 1][j + 1] + 1
                : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const added = [];
    const removed = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (before[i] === after[j]) { i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) { removed.push(before[i]); i++; }
        else { added.push(after[j]); j++; }
    }
    while (i < n) removed.push(before[i++]);
    while (j < m) added.push(after[j++]);

    return {
        changed: added.length > 0 || removed.length > 0,
        addedLines: added.slice(0, MAX_REPORTED_LINES),
        removedLines: removed.slice(0, MAX_REPORTED_LINES),
        addedCount: added.length,
        removedCount: removed.length,
        truncated: added.length > MAX_REPORTED_LINES || removed.length > MAX_REPORTED_LINES,
    };
}
