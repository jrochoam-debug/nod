export const isQuietReply = (value: string) =>
  /^\s*`?NO_REPLY`?(?!@)(?:\b|$)/i.test(value) ||
  (value.trim().length <= 200 && /\bNO_REPLY\b(?!@)/i.test(value));

export const isNoReplyMarker = (value: string) =>
  /^[\s`*_"'“”‘’]*NO_REPLY[\s`*_"'“”‘’.]*$/i.test(value);

const namedNoReply =
  /NO_REPLY(?:[@<>/]\S|\.[\p{L}\p{N}])|[\w-][@/]NO_REPLY|<\s*NO_REPLY|\[\s*NO_REPLY\s*\]|\b(?:from|sender|subject|reply-to|to)\s*:[\s`*_"'“”‘’]*NO_REPLY|\b(?:from|by|via|sender)\s+[\s`*_"'“”‘’(]*NO_REPLY/iu;

export const isScheduledQuietReply = (value: string) =>
  isNoReplyMarker(value) ||
  (value.trim().length <= 200 &&
    isQuietReply(value) &&
    !namedNoReply.test(value) &&
    /^[^\p{L}\p{N}]*NO_REPLY\b|\bNO_REPLY[^\p{L}\p{N}]*$/iu.test(value));
