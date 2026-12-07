# Spec: inv

<!-- forge:doc spec v1 -->

## Requirements

### R-001 Invoice list

- AC-001.1: Given invoices exist, when the clerk opens the invoice list, then the list shows number, customer, issue date, total and status.
- AC-001.2: Given a draft invoice, when the clerk opens it, then the detail page shows its fields.

### R-002 Send an invoice

- AC-002.1: Given a draft invoice, when the clerk sends it, then the status is saved as sent and the customer gets an email. surface: web, email

### R-003 Paid invoices are locked

- AC-003.1 [fail]: Given a paid invoice, when the clerk opens it, then the page shows no delete button.
