// member-kinds.js — "What kind of mover are you?": the kinds a member picks at signup or in
// settings (users.kinds TEXT[]). The app opens the studio list and the dashboard on them.
// Private: returned only to the member (login, signup, their own settings), never on a public
// or other-member response.
//
// Kept in step with the frontend's src/utils/kinds.js (the ids only).

const KINDS = ['run', 'yoga', 'shiatsu', 'pilates', 'lift'];
const ALLOWED = new Set(KINDS);
const MAX_KINDS = KINDS.length;

// An array of at most 5 allowed ids. Duplicates are dropped, the member's order is kept (the
// first kind is the one the studio list opens on). Anything else is refused.
// Returns { kinds } or { error }.
function parseKinds(value) {
  if (!Array.isArray(value)) return { error: 'kinds must be a list' };
  if (value.length > MAX_KINDS) return { error: `Choose at most ${MAX_KINDS} kinds` };
  const kinds = [];
  for (const k of value) {
    if (typeof k !== 'string' || !ALLOWED.has(k)) return { error: 'Unknown kind' };
    if (!kinds.includes(k)) kinds.push(k);
  }
  return { kinds };
}

module.exports = { KINDS, MAX_KINDS, parseKinds };
