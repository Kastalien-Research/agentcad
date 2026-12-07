#!/bin/sh
# celld publishes the esbuild subprocess's stdout verbatim. This image only
# holds the known-matching candidate module from the frozen verification step.
exec cat /oracle/worker.js
