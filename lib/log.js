'use strict';

const { isNativeError } = require('node:util').types;

const MAX_TEXT = 1000;
const MAX_FRAMES = 50;
const MAX_CAUSES = 4;
// Control and format characters, line and paragraph separators
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const FRAME = /^ {4}at .*$/gm;
const UNREADABLE = 'Error without a readable text';

const escapeChar = (char) => `\\u{${char.codePointAt(0).toString(16)}}`;

// Text with parts that a client can write, on one line of the log
const logText = (text) => {
  const isLong = text.length > MAX_TEXT;
  const shown = isLong ? `${text.slice(0, MAX_TEXT)}...` : text;
  return shown.replace(UNSAFE, escapeChar);
};

// By type: data of a client can have any fields. Errors that the context of
// the application creates are not instances of the class here
const isError = (value) => value instanceof Error || isNativeError(value);

// Methods put arguments of a client into their messages. Only the frames
// behind the message have lines of their own. The stack does not hold a
// message that was changed later and then stays one line
const stackText = (error) => {
  const { stack } = error;
  const message = String(error.message);
  if (typeof stack !== 'string' || stack === '') return logText(String(error));
  const start = stack.indexOf(message);
  if (start === -1) return logText(stack);
  const lineEnd = stack.indexOf('\n', start + message.length);
  const end = lineEnd === -1 ? stack.length : lineEnd;
  const lines = [logText(stack.slice(0, end))];
  for (const match of stack.slice(end).matchAll(FRAME)) {
    if (lines.length > MAX_FRAMES) break;
    lines.push(logText(match[0]));
  }
  return lines.join('\n');
};

const valueText = (value) => {
  const message = value?.message;
  const isText = typeof message === 'string' && message !== '';
  return logText(isText ? message : String(value));
};

// A thrown value with its causes for the log. It is asked for where an
// error is handled, so it never throws one
const errorText = (value) => {
  const parts = [];
  let error = value;
  try {
    for (let i = 0; i <= MAX_CAUSES; i++) {
      if (!isError(error)) {
        parts.push(valueText(error));
        break;
      }
      parts.push(stackText(error));
      error = error.cause;
      if (error === undefined) break;
    }
  } catch {
    parts.push(UNREADABLE);
  }
  return parts.join('\nCause: ');
};

module.exports = { logText, isError, errorText };
