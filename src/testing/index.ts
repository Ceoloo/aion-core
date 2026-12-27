/**
 * `@aion/core/testing`: helpers for proving an adapter against a Core contract.
 *
 * A separate entry point on purpose. The main entry never imports it, so
 * production code does not load it. No test runner is required.
 */
export {
  InMemoryCrmConnector,
  InMemoryCrmRemote,
  type InMemoryCrmConnectorOptions,
} from './in-memory-crm-connector.js';
export {
  crmConnectorConformanceCases,
  type CrmConformanceCase,
  type CrmConformanceHarness,
  type CrmConformanceSetup,
} from './crm-connector-conformance.js';
