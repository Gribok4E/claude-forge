'use strict';

function vatOf(lines, rate) {
  const net = lines.reduce((sum, line) => sum + line.net, 0);
  return Math.round(net * rate * 100) / 100;
}

module.exports = { vatOf };
