export function normalizeDaytonaApiKey(value) {
  let key = String(value || '').replace(/^\uFEFF/, '').trim();
  key = key.replace(/^DAYTONA_API_KEY\s*=\s*/i, '').trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  key = key.replace(/^Bearer\s+/i, '').trim();
  return key;
}

export function daytonaErrorStatus(error) {
  const status = error?.statusCode ?? error?.status ?? error?.response?.status;
  return Number.isInteger(status) ? status : undefined;
}

export function isDaytonaAuthError(error) {
  return daytonaErrorStatus(error) === 401 || error?.name === 'DaytonaAuthenticationError' || error?.name === 'AuthenticationError';
}

export function isDaytonaAccessError(error) {
  return [401, 403, 404].includes(daytonaErrorStatus(error))
    || error?.code === 'NOT_FOUND'
    || isDaytonaAuthError(error)
    || error?.name === 'DaytonaAuthorizationError';
}
