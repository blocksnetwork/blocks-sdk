/**
 * Protocol versioning constants and helpers for the Blocks Node SDK.
 *
 * Centralizes the protocol version contract so no other file needs to
 * hardcode version strings or header names.
 */

/** Current protocol version used by this SDK build. */
export const CURRENT_PROTOCOL_VERSION = '2026-05-01';

/** All protocol versions this SDK can speak. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [CURRENT_PROTOCOL_VERSION];

/**
 * Declared at connect by an instance that lets the backend mint its
 * instanceId. A connect declaration only, never a task or header version: a
 * published SDK fails a targeted StartTask whose version it lacks.
 */
export const SESSION_WIRE_PROTOCOL_VERSION = '2026-12-01';

/** Protocol versions that are deprecated but still functional. */
export const DEPRECATED_PROTOCOL_VERSIONS: readonly string[] = [];

/** HTTP header name for protocol version negotiation. */
export const PROTOCOL_VERSION_HEADER = 'Blocks-Protocol-Version';

/** SDK package version (kept in sync with package.json manually). */
export const SDK_VERSION = '0.1.27';

/**
 * The `protocolVersions` an instance declares at connect. One that brings its
 * own instanceId connects as an SDK from before the session wire did, so it
 * leaves the session-wire version out.
 */
export function connectProtocolVersions(ownInstanceId: boolean): string[] {
  return ownInstanceId
    ? [...SUPPORTED_PROTOCOL_VERSIONS]
    : [...SUPPORTED_PROTOCOL_VERSIONS, SESSION_WIRE_PROTOCOL_VERSION];
}

/**
 * The `protocolVersions` an instance declares in Presence. The session-wire
 * version there means "this instance renews its own control token", so a
 * StartTask producer leaves the control token out; an instance connect gave
 * no renewable token leaves it out and still takes StartTask's.
 */
export function presenceProtocolVersions(renewsControlToken: boolean): string[] {
  return connectProtocolVersions(!renewsControlToken);
}

/** Check whether a given protocol version is supported by this SDK. */
export function isProtocolVersionSupported(version: string): boolean {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(version);
}
