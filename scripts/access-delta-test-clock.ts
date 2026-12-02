// Imported only by the synthetic native CLI tests, never by an operator command.
// Keep both export freshness and the fixed paid-through dataset at its anchor.
import { mock } from "node:test";
import { NOW_ISO } from "./access-delta.fixtures";

mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW_ISO) });
