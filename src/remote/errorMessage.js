// src/remote/errorMessage.js
//
// What the emergency remote writes of an error, in its log and in its answers.

/**
 * The message of an error, or its code when it has none: a connection refused
 * on every address of a host is an AggregateError with the code alone. With
 * neither, String() gives the error's name. Never the error as an object, which
 * may carry a request to Discord, tokens included.
 */
function errorMessage(err) {
  return String(err?.message || err?.code || err);
}

export { errorMessage };
