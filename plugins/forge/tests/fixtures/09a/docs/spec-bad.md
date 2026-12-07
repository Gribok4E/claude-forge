# Spec: shop orders

## Requirements

### R-001 Place an order
source: user
- AC-001.1: a valid order is stored

### R-002 Payment refusal is shown
Signals: ok=payment accepted; fail=payment refused
Signals: none (twice)
- AC-002.1: a refused payment shows a message

### R-003 Static help page
Signals: we log something
- AC-003.1: the help page opens
