// Apply a unified diff to text content.
//
// The agent supplies only the diff (not the whole file), so edits stay
// small, reviewable and cheap in tokens. Context and removed lines are
// verified exactly before anything is written: a stale diff fails loudly
// instead of silently corrupting the file.
//
// Syntax is deliberately loose — models routinely get hunk header counts
// wrong (@@ -349,6 +349,16 @@ over 8 old / 17 new lines), drop the
// closing @@, omit counts, or drop the leading space on context lines.
// Header counts are ignored and inferred from the hunk body; the exact
// context match is what keeps the edit safe.

function stripFences(diff) {
  const text = String(diff ?? '').replace(/\r\n/g, '\n');
  const fenced = text.match(/^\s*```(?:diff|patch)?\n([\s\S]*?)\n```\s*$/);
  return fenced ? fenced[1] : text;
}

export function parseUnifiedDiff(diff) {
  const text = stripFences(diff);
  if (!text.trim()) throw new Error('edit_file requires a non-empty unified diff.');
  if (text.length > 512 * 1024) throw new Error('Diff exceeds 512 KB. Split the edit into smaller diffs.');
  const lines = text.split('\n');
  const hunks = [];
  let current = null;
  for (const line of lines) {
    // Loose header: counts optional, closing @@ optional, extra spaces and
    // a trailing function-context label allowed. Counts are never trusted.
    const header = line.match(/^\s*@@+\s*-(\d+)(?:\s*,\s*\d+)?\s+\+(\d+)(?:\s*,\s*\d+)?\s*(?:@@+)?(?:\s.*)?$/)
      || line.match(/^\s*-(\d+)(?:\s*,\s*\d+)?\s+\+(\d+)(?:\s*,\s*\d+)?\s*$/);
    if (header) {
      current = {
        oldStart: Number(header[1]),
        oldCount: 0, // inferred below
        newStart: Number(header[2]),
        newCount: 0, // inferred below
        entries: []
      };
      hunks.push(current);
      continue;
    }
    if (!current) {
      // File headers (diff --git, index, --- a/path, +++ b/path) are ignored;
      // the tool's `path` argument is authoritative.
      if (/^(diff --git |index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(line) || line === '') continue;
      if (/^[ +-]/.test(line)) {
        // Headerless diff: implicit hunk, relocated by unique context match.
        current = { oldStart: 1, oldCount: 0, newStart: 1, newCount: 0, entries: [] };
        hunks.push(current);
      } else {
        throw new Error(`Invalid diff: expected a hunk header (@@ -a,b +c,d @@), got "${line.slice(0, 80)}".`);
      }
    }
    if (line.startsWith('\\')) {
      const last = current.entries.at(-1);
      if (last) last.noNewline = true;
      continue;
    }
    if (/^(diff --git |--- (a\/|\/)|\+\+\+ (b\/|\/))/.test(line)) {
      // Next file's header; this tool edits one path, later hunks still apply.
      current = null;
      continue;
    }
    const marker = line[0];
    if (marker === ' ' || marker === '-' || marker === '+') {
      current.entries.push({ type: marker, text: line.slice(1) });
    } else if (line === '') {
      // A bare empty line inside a hunk is a context line with empty text
      // (some generators drop the leading space). Trailing ones are pruned
      // below: they are usually just the diff's final newline / separator.
      current.entries.push({ type: ' ', text: '', bareEmpty: true });
    } else {
      // Unmarked line: generators often drop the leading space on context.
      // Treat the whole line as context; exact-match verification below
      // still refuses it if it is not really in the file.
      current.entries.push({ type: ' ', text: line });
    }
  }
  if (!hunks.length) throw new Error('Invalid diff: no hunks found. Use unified diff format with @@ -a,b +c,d @@ headers.');
  for (const hunk of hunks) {
    while (hunk.entries.at(-1)?.bareEmpty) hunk.entries.pop();
    // Infer counts from the body — header counts are ignored entirely.
    hunk.oldCount = hunk.entries.filter(entry => entry.type !== '+').length;
    hunk.newCount = hunk.entries.filter(entry => entry.type !== '-').length;
    if (!hunk.entries.some(entry => entry.type !== ' ')) {
      throw new Error('Invalid diff: a hunk contains no added or removed lines.');
    }
  }
  return hunks;
}

function matchesAt(lines, index, expected) {
  if (index < 0 || index + expected.length > lines.length) return false;
  return expected.every((text, offset) => lines[index + offset] === text);
}

export function applyUnifiedDiff(content, diff) {
  const original = String(content ?? '');
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const hadFinalNewline = original === '' || /\n$/.test(original);
  const lines = original === '' ? [] : original.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const hunks = parseUnifiedDiff(diff);
  let additions = 0;
  let deletions = 0;
  let delta = 0;
  let finalNewline = hadFinalNewline;

  for (const hunk of hunks) {
    const oldLines = hunk.entries.filter(entry => entry.type !== '+').map(entry => entry.text);
    const newEntries = hunk.entries.filter(entry => entry.type !== '-');
    let index = (hunk.oldStart === 0 ? 0 : hunk.oldStart - 1) + delta;
    if (!matchesAt(lines, index, oldLines)) {
      // Stale line numbers are common; relocate only when the old block
      // occurs exactly once, otherwise refuse rather than guess.
      const candidates = [];
      for (let i = 0; i + oldLines.length <= lines.length; i += 1) {
        if (matchesAt(lines, i, oldLines)) candidates.push(i);
      }
      if (candidates.length === 1) index = candidates[0];
      else if (candidates.length > 1) {
        throw new Error(`Diff hunk @@ -${hunk.oldStart},${hunk.oldCount} @@ is ambiguous: its context matches ${candidates.length} places. Add more context lines.`);
      } else {
        const preview = oldLines.slice(0, 3).join(' / ').slice(0, 160);
        throw new Error(`Diff does not apply: context not found near line ${hunk.oldStart} (${preview}). Re-read the file and regenerate the diff.`);
      }
    }
    const touchesEnd = index + oldLines.length >= lines.length;
    lines.splice(index, oldLines.length, ...newEntries.map(entry => entry.text));
    additions += hunk.entries.filter(entry => entry.type === '+').length;
    deletions += hunk.entries.filter(entry => entry.type === '-').length;
    delta += newEntries.length - oldLines.length;
    if (touchesEnd) {
      const lastNew = newEntries.at(-1);
      finalNewline = lastNew ? !lastNew.noNewline : true;
    }
  }

  const body = lines.join(newline);
  return {
    content: body === '' ? '' : body + (finalNewline ? newline : ''),
    hunks: hunks.length,
    additions,
    deletions
  };
}
