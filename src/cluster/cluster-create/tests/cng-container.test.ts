/**
 * Unit tests for the pure CNG container helpers.
 *
 * Run on their own:
 *   node --import tsx --test src/cluster/cluster-create/tests/cng-container.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cngContainerImage, cngContainerName, cngContainerStartScript } from "../cng-container.js";

test("cngContainerImage maps versions the way cbdinocluster does for non-RHCC images", () => {
  assert.equal(cngContainerImage("1.2.1-123"), "ghcr.io/cb-vanilla/cloud-native-gateway:1.2.1-123");
  assert.equal(cngContainerImage("1.2.1"), "couchbase/cloud-native-gateway:1.2.1");
  assert.equal(cngContainerImage("@example.com/my/gateway:dev"), "example.com/my/gateway:dev");
});

test("the start script certifies a fixed IP and starts the gateway at it", () => {
  const script = cngContainerStartScript({
    name: cngContainerName("abc123"),
    image: "ghcr.io/cb-vanilla/cloud-native-gateway:1.2.1-123",
    cbHost: "172.18.0.2",
    username: "Administrator",
    password: "it's secret",
    logLevel: "debug",
  });
  assert.match(script, /^name=fit-cng-abc123$/m);
  assert.match(script, /^cbhost=172\.18\.0\.2$/m);
  assert.match(script, /subjectAltName=IP:%s,DNS:%s/);
  assert.match(script, /--ip "\$ip"/);
  assert.match(script, /echo "\$ip" > "\$dir\/ip"/);
  assert.match(script, /--cert \/certs\/tls\.crt --key \/certs\/tls\.key/);
  assert.match(script, /--log-level debug/);
  // Values are shell-quoted.
  assert.match(script, /--cb-pass 'it'\\''s secret'/);
  // Re-runs replace a previous container of the same name.
  assert.match(script, /docker rm -f "\$name"/);
  // Readiness is a TLS handshake verified against the CA, for that IP.
  assert.match(script, /-CAfile "\$dir\/ca\.crt" -verify_ip "\$ip" -verify_return_error/);
});
