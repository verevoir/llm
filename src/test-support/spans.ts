/**
 * A recorder of the model spans a test file's calls make. Importing it
 * registers a global tracer provider whose spans `spanExporter` keeps; Vitest
 * gives each test file its own copy of this module.
 *
 * The build leaves this directory out (`tsconfig.build.json`), so nothing here
 * is published.
 */

import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';

export const spanExporter = new InMemorySpanExporter();

trace.setGlobalTracerProvider(
  new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] })
);
