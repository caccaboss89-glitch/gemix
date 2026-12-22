// src/config/processRole.js
//
// Which of GemiX's programs this process is. env.js reads the role as it loads
// and requires only that program's variables. An entry point other than the
// bot's declares its role before importing anything that reaches env.js, so
// this module, the one it imports statically, imports nothing itself.

const ROLES = ['bot', 'pcAgent', 'remote'];

let declaredRole = null;
let roleRead = false;

/** Declare what this process is; without a declaration it is the bot. */
function declareProcessRole(role) {
  if (!ROLES.includes(role)) {
    throw new Error(`Unknown process role "${role}"; allowed: ${ROLES.join(', ')}`);
  }
  if (roleRead) {
    throw new Error(`The process role "${role}" must be declared before env.js is loaded`);
  }
  if (declaredRole && declaredRole !== role) {
    throw new Error(`The process role is already declared as "${declaredRole}", not "${role}"`);
  }
  declaredRole = role;
}

/** The role of this process. Reading it settles it: no declaration is accepted afterwards. */
function processRole() {
  roleRead = true;
  return declaredRole || 'bot';
}

export { declareProcessRole, processRole };
