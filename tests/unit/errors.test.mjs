import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {
  ERROR_CATEGORIES,
  SalesforceError,
  isTransientCategory,
  isRetryableError,
  categoryForStatus,
  normalizeRestError,
  normalizeSoapError,
  createLocalError,
  toDebugString
} from "../../addon/shared/index.js";

describe("error normalization", () => {
  test("maps HTTP status codes to categories", () => {
    assert.equal(categoryForStatus(0), ERROR_CATEGORIES.NETWORK_FAILURE);
    assert.equal(categoryForStatus(400), ERROR_CATEGORIES.BAD_REQUEST);
    assert.equal(categoryForStatus(401), ERROR_CATEGORIES.AUTHENTICATION);
    assert.equal(categoryForStatus(403), ERROR_CATEGORIES.AUTHORIZATION);
    assert.equal(categoryForStatus(404), ERROR_CATEGORIES.NOT_FOUND);
    assert.equal(categoryForStatus(429), ERROR_CATEGORIES.RATE_LIMITED);
    assert.equal(categoryForStatus(500), ERROR_CATEGORIES.SERVER_ERROR);
    assert.equal(categoryForStatus(599), ERROR_CATEGORIES.SERVER_ERROR);
    assert.equal(categoryForStatus(200), ERROR_CATEGORIES.UNKNOWN);
  });

  test("transient categories are limited to rate-limited/server/network/timeout", () => {
    for (const category of [
      ERROR_CATEGORIES.RATE_LIMITED,
      ERROR_CATEGORIES.SERVER_ERROR,
      ERROR_CATEGORIES.NETWORK_FAILURE,
      ERROR_CATEGORIES.TIMEOUT
    ]) {
      assert.equal(isTransientCategory(category), true, category);
    }
    for (const category of [
      ERROR_CATEGORIES.AUTHENTICATION,
      ERROR_CATEGORIES.AUTHORIZATION,
      ERROR_CATEGORIES.BAD_REQUEST,
      ERROR_CATEGORIES.NOT_FOUND,
      ERROR_CATEGORIES.CANCELLED,
      ERROR_CATEGORIES.BUDGET_EXCEEDED
    ]) {
      assert.equal(isTransientCategory(category), false, category);
    }
  });

  test("normalizeRestError classifies sfConn Unauthorized as authentication", () => {
    const raw = Object.assign(new Error("New access token needed"), {name: "Unauthorized"});
    const err = normalizeRestError(raw, {url: "/x", method: "GET"});
    assert.equal(err.category, ERROR_CATEGORIES.AUTHENTICATION);
    assert.equal(err.statusCode, 401);
    assert.equal(err.original, raw);
    assert.equal(err.url, "/x");
    assert.equal(err.retryable, false);
  });

  test("normalizeRestError classifies sfConn Forbidden as authorization", () => {
    const raw = Object.assign(new Error("Insufficient Privileges"), {name: "Forbidden"});
    const err = normalizeRestError(raw);
    assert.equal(err.category, ERROR_CATEGORIES.AUTHORIZATION);
    assert.equal(err.statusCode, 403);
    assert.equal(err.retryable, false);
  });

  test("normalizeRestError classifies AbortError as cancelled (never retried)", () => {
    const raw = Object.assign(new Error("The request was aborted."), {name: "AbortError"});
    const err = normalizeRestError(raw);
    assert.equal(err.category, ERROR_CATEGORIES.CANCELLED);
    assert.equal(err.retryable, false);
  });

  test("normalizeRestError classifies status 0 network error (timeout prose => timeout)", () => {
    const online = Object.assign(new Error("Network error, offline"), {name: "SalesforceRestError", status: 0});
    assert.equal(normalizeRestError(online).category, ERROR_CATEGORIES.NETWORK_FAILURE);

    const timedOut = Object.assign(new Error("Request timed out"), {name: "SalesforceRestError", status: 0});
    assert.equal(normalizeRestError(timedOut).category, ERROR_CATEGORIES.TIMEOUT);
  });

  test("normalizeRestError accepts the status property emitted by sfConn", () => {
    const error = Object.assign(new Error("missing"), {
      name: "SalesforceRestError",
      status: 404
    });
    assert.equal(normalizeRestError(error).category, ERROR_CATEGORIES.NOT_FOUND);
  });

  test("normalizeRestError distinguishes malformed responses", () => {
    const error = new SyntaxError("Unexpected token");
    assert.equal(normalizeRestError(error).category, ERROR_CATEGORIES.MALFORMED_RESPONSE);
  });

  test("normalizeRestError classifies 429 as rate limited and retryable", () => {
    const raw = Object.assign(new Error("API limit"), {name: "SalesforceRestError", status: 429});
    const err = normalizeRestError(raw);
    assert.equal(err.category, ERROR_CATEGORIES.RATE_LIMITED);
    assert.equal(err.retryable, true);
  });

  test("normalizeRestError passes SalesforceError through (enriching context)", () => {
    const already = new SalesforceError(ERROR_CATEGORIES.NOT_FOUND, "missing", {statusCode: 404});
    const err = normalizeRestError(already, {url: "/x", method: "GET"});
    assert.equal(err.category, ERROR_CATEGORIES.NOT_FOUND);
    assert.equal(err.url, "/x");
  });

  test("normalizeSoapError maps SOAP fault codes", () => {
    const auth = normalizeSoapError(Object.assign(new Error("Invalid session"), {name: "SalesforceSoapError", detail: {}, faultCode: "INVALID_SESSION_ID"}));
    assert.equal(auth.category, ERROR_CATEGORIES.AUTHENTICATION);

    const denied = normalizeSoapError(Object.assign(new Error("Insufficient Access"), {name: "SalesforceSoapError", detail: {}, faultCode: "INSUFFICIENT_ACCESS"}));
    assert.equal(denied.category, ERROR_CATEGORIES.AUTHORIZATION);

    const limited = normalizeSoapError(Object.assign(new Error("API limit exceeded"), {name: "SalesforceSoapError", detail: {}, faultCode: "REQUEST_LIMIT_EXCEEDED"}));
    assert.equal(limited.category, ERROR_CATEGORIES.RATE_LIMITED);
  });

  test("createLocalError and toDebugString round-trip useful debugging info", () => {
    const err = createLocalError(ERROR_CATEGORIES.UNSUPPORTED_CAPABILITY, "no streaming");
    assert.ok(isRetryableError(err) === false);
    const s = toDebugString(err);
    assert.match(s, /unsupportedCapability/);
    assert.match(s, /no streaming/);
  });
});
