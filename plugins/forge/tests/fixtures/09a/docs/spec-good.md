# Spec: shop orders

## Requirements

### R-001 Place an order
source: user
user-visible: yes
Signals: ok=order placed; fail=order refused
- AC-001.1: a valid order is stored

### R-002 Payment refusal is shown
source: user
user-visible: yes
Signals: ok=payment accepted; fail=payment refused
- AC-002.1: a refused payment shows a message

### R-003 Static help page
source: user
user-visible: yes
Signals: none (static page)
- AC-003.1: the help page opens

### R-004 (withdrawn) Old export
