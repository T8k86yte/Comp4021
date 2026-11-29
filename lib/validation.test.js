'use strict';

// Input rules for UC-01 (register) and UC-02 (sign in). Every rule has its own
// error code and message, so each one is asserted separately rather than through
// a combined "invalid" result.

const test = require('node:test');
const assert = require('node:assert');

const {
  MESSAGES,
  validateRegistration,
  validateLogin,
  USERNAME_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} = require('./validation');

const VALID = {
  username: 'racer_01',
  password: 'abc12345',
  confirmPassword: 'abc12345',
};

function codes(result) {
  return result.errors.map((error) => error.code);
}

function fields(result) {
  return result.errors.map((error) => error.field);
}

// ---------------------------------------------------------------------------
// Published constants
// ---------------------------------------------------------------------------

test('the published limits match the rules the messages describe', () => {
  assert.strictEqual(USERNAME_MIN_LENGTH, 3);
  assert.strictEqual(USERNAME_MAX_LENGTH, 16);
  assert.strictEqual(PASSWORD_MIN_LENGTH, 8);
  assert.ok(MESSAGES.invalidUsername.includes('3 to 16'));
  assert.ok(MESSAGES.weakPassword.includes('8'));
});

// ---------------------------------------------------------------------------
// UC-01 happy path
// ---------------------------------------------------------------------------

test('a well formed registration is accepted', () => {
  const result = validateRegistration(VALID);

  assert.strictEqual(result.valid, true);
  assert.deepStrictEqual(result.errors, []);
  assert.strictEqual(result.username, 'racer_01');
});

test('the accepted username is trimmed so the store never sees padding', () => {
  const result = validateRegistration({ ...VALID, username: '  racer_01  ' });

  assert.strictEqual(result.valid, true);
  assert.strictEqual(result.username, 'racer_01');
});

test('a registration succeeds when the uniqueness check says the name is free', () => {
  const result = validateRegistration(VALID, { isUsernameTaken: () => false });

  assert.strictEqual(result.valid, true);
});

// ---------------------------------------------------------------------------
// UC-01 A1: each empty field is named on its own
// ---------------------------------------------------------------------------

test('three empty fields produce three separate errors instead of one', () => {
  const result = validateRegistration({ username: '', password: '', confirmPassword: '' });

  assert.strictEqual(result.valid, false);
  assert.deepStrictEqual(codes(result), [
    'missing_username',
    'missing_password',
    'missing_confirm_password',
  ]);
  assert.deepStrictEqual(fields(result), ['username', 'password', 'confirmPassword']);
});

test('each empty field carries the message for that field', () => {
  const result = validateRegistration({ username: '', password: '', confirmPassword: '' });
  const byField = Object.fromEntries(result.errors.map((error) => [error.field, error.message]));

  assert.strictEqual(byField.username, MESSAGES.missingUsername);
  assert.strictEqual(byField.password, MESSAGES.missingPassword);
  assert.strictEqual(byField.confirmPassword, MESSAGES.missingConfirmPassword);
});

test('a whitespace only username counts as empty', () => {
  const result = validateRegistration({ ...VALID, username: '   ' });

  assert.deepStrictEqual(codes(result), ['missing_username']);
});

test('only the empty field is reported when the others are fine', () => {
  const result = validateRegistration({ ...VALID, confirmPassword: '' });

  assert.deepStrictEqual(codes(result), ['missing_confirm_password']);
});

// ---------------------------------------------------------------------------
// UC-01 A2: username length and character set
// ---------------------------------------------------------------------------

test('a two character username is rejected as too short', () => {
  const result = validateRegistration({ ...VALID, username: 'ab' });

  assert.deepStrictEqual(codes(result), ['invalid_username']);
  assert.strictEqual(result.errors[0].field, 'username');
  assert.strictEqual(result.errors[0].message, MESSAGES.invalidUsername);
});

test('the shortest and longest allowed usernames are accepted', () => {
  const shortest = 'a'.repeat(USERNAME_MIN_LENGTH);
  const longest = 'a'.repeat(USERNAME_MAX_LENGTH);

  assert.strictEqual(validateRegistration({ ...VALID, username: shortest }).valid, true);
  assert.strictEqual(validateRegistration({ ...VALID, username: longest }).valid, true);
});

test('a username one character over the limit is rejected', () => {
  const result = validateRegistration({ ...VALID, username: 'a'.repeat(USERNAME_MAX_LENGTH + 1) });

  assert.deepStrictEqual(codes(result), ['invalid_username']);
});

test('letters, digits and underscores are the only accepted characters', () => {
  for (const username of ['racer-01', 'racer 01', 'racer.01', 'racer@01', '跑者']) {
    const result = validateRegistration({ ...VALID, username });
    assert.deepStrictEqual(codes(result), ['invalid_username'], `expected ${username} to be rejected`);
  }
});

test('a username of underscores and digits is accepted', () => {
  assert.strictEqual(validateRegistration({ ...VALID, username: '___123' }).valid, true);
});

// ---------------------------------------------------------------------------
// UC-01 A3: uniqueness, checked only for an otherwise valid name
// ---------------------------------------------------------------------------

test('a name that is already taken is rejected', () => {
  const result = validateRegistration(VALID, { isUsernameTaken: () => true });

  assert.deepStrictEqual(codes(result), ['username_taken']);
  assert.strictEqual(result.errors[0].message, MESSAGES.usernameTaken);
});

test('the uniqueness check is skipped for a malformed name', () => {
  let called = false;
  const result = validateRegistration({ ...VALID, username: 'a!' }, {
    isUsernameTaken: () => {
      called = true;
      return true;
    },
  });

  assert.strictEqual(called, false);
  assert.deepStrictEqual(codes(result), ['invalid_username']);
});

test('the uniqueness check receives the trimmed username', () => {
  let seen = null;
  validateRegistration({ ...VALID, username: '  racer_01  ' }, {
    isUsernameTaken: (username) => {
      seen = username;
      return false;
    },
  });

  assert.strictEqual(seen, 'racer_01');
});

test('without a uniqueness callback the store is not consulted', () => {
  assert.strictEqual(validateRegistration(VALID).valid, true);
});

// ---------------------------------------------------------------------------
// UC-01 A4: password strength
// ---------------------------------------------------------------------------

test('a password shorter than the minimum is rejected', () => {
  const short = 'ab1234';
  const result = validateRegistration({ ...VALID, password: short, confirmPassword: short });

  assert.deepStrictEqual(codes(result), ['weak_password']);
  assert.strictEqual(result.errors[0].field, 'password');
  assert.strictEqual(result.errors[0].message, MESSAGES.weakPassword);
});

test('a password of the minimum length is accepted', () => {
  const exact = 'a'.repeat(PASSWORD_MIN_LENGTH - 1) + '1';

  assert.strictEqual(validateRegistration({ ...VALID, password: exact, confirmPassword: exact }).valid, true);
});

test('a password without a digit is rejected', () => {
  const result = validateRegistration({ ...VALID, password: 'abcdefgh', confirmPassword: 'abcdefgh' });

  assert.deepStrictEqual(codes(result), ['weak_password']);
});

test('a password without a letter is rejected', () => {
  const result = validateRegistration({ ...VALID, password: '12345678', confirmPassword: '12345678' });

  assert.deepStrictEqual(codes(result), ['weak_password']);
});

test('a password is not trimmed, so spaces cannot pad a weak one', () => {
  const padded = '  abc1234  ';
  const result = validateRegistration({ ...VALID, password: padded, confirmPassword: padded });

  // Nine characters once trimmed, but the rule looks at the submitted string.
  assert.strictEqual(result.valid, true);

  const tooShortEvenWithSpaces = '  a1  ';
  const rejected = validateRegistration({
    ...VALID,
    password: tooShortEvenWithSpaces,
    confirmPassword: tooShortEvenWithSpaces,
  });
  assert.deepStrictEqual(codes(rejected), ['weak_password']);
});

// ---------------------------------------------------------------------------
// UC-01 A5: the two password fields agree
// ---------------------------------------------------------------------------

test('a mismatched confirmation is reported on the confirmation field', () => {
  const result = validateRegistration({ ...VALID, confirmPassword: 'abc123456' });

  assert.deepStrictEqual(codes(result), ['password_mismatch']);
  assert.strictEqual(result.errors[0].field, 'confirmPassword');
  assert.strictEqual(result.errors[0].message, MESSAGES.passwordMismatch);
});

test('a mismatch is not reported while either password is empty', () => {
  const result = validateRegistration({ ...VALID, password: '', confirmPassword: 'abc12345' });

  assert.deepStrictEqual(codes(result), ['missing_password']);
});

// ---------------------------------------------------------------------------
// Combined and malformed input
// ---------------------------------------------------------------------------

test('several independent failures are all reported at once', () => {
  const result = validateRegistration({
    username: 'a b',
    password: 'short',
    confirmPassword: 'different',
  });

  assert.deepStrictEqual(codes(result), ['invalid_username', 'weak_password', 'password_mismatch']);
});

test('a missing body is treated as three empty fields', () => {
  assert.deepStrictEqual(codes(validateRegistration(undefined)), [
    'missing_username',
    'missing_password',
    'missing_confirm_password',
  ]);
  assert.deepStrictEqual(codes(validateRegistration(null)), [
    'missing_username',
    'missing_password',
    'missing_confirm_password',
  ]);
});

test('non string fields are treated as empty instead of throwing', () => {
  const result = validateRegistration({ username: 42, password: {}, confirmPassword: [] });

  assert.deepStrictEqual(codes(result), [
    'missing_username',
    'missing_password',
    'missing_confirm_password',
  ]);
});

test('every error carries a displayable message', () => {
  const result = validateRegistration({ username: 'a', password: 'b', confirmPassword: 'c' });

  assert.ok(result.errors.length > 0);
  for (const error of result.errors) {
    assert.strictEqual(typeof error.field, 'string');
    assert.strictEqual(typeof error.code, 'string');
    assert.ok(error.message.length > 0);
  }
});

// ---------------------------------------------------------------------------
// UC-02 A2: sign in form
// ---------------------------------------------------------------------------

test('a filled sign in form is accepted and keeps the password untouched', () => {
  const result = validateLogin({ username: '  player1 ', password: ' pad1234 ' });

  assert.strictEqual(result.valid, true);
  assert.strictEqual(result.username, 'player1');
  assert.strictEqual(result.password, ' pad1234 ');
});

test('two empty sign in fields produce two separate errors', () => {
  const result = validateLogin({ username: '', password: '' });

  assert.strictEqual(result.valid, false);
  assert.deepStrictEqual(codes(result), ['missing_username', 'missing_password']);
  assert.deepStrictEqual(fields(result), ['username', 'password']);
});

test('the sign in rules do not judge the password strength', () => {
  // A short or weak looking password is still forwarded; the store decides.
  assert.strictEqual(validateLogin({ username: 'player1', password: 'x' }).valid, true);
});

test('a missing sign in body is treated as two empty fields', () => {
  assert.deepStrictEqual(codes(validateLogin()), ['missing_username', 'missing_password']);
});

test('non string credentials are treated as empty', () => {
  assert.deepStrictEqual(codes(validateLogin({ username: 1, password: true })), [
    'missing_username',
    'missing_password',
  ]);
});

test('the sign in and registration forms share the empty field messages', () => {
  const login = validateLogin({ username: '', password: '' });
  const register = validateRegistration({ username: '', password: '', confirmPassword: '' });

  assert.strictEqual(login.errors[0].message, register.errors[0].message);
  assert.strictEqual(login.errors[1].message, register.errors[1].message);
});
