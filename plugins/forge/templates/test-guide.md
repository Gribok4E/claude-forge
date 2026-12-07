# Manual test guide: <feature>

<!-- forge:doc test-guide v1 -->

## <M>: <title of the milestone>

### Build and run

<The exact commands and the folder to start them in. Example: in the repo root, `./dev up`.>

### Setup

<How to reset to a clean state. Test data. The user and the role. Config values.>

### Steps

1. <The exact input: URL, screen, button, field values.>
   Expected: <what the user sees after this step.>
2. <The next input.>
   Expected: <the result.>

### Check the data

<The exact SQL query or command, and the rows or the output to expect.>

### Negative cases

- <Input that must fail.> Expected: <the exact error text or status.>

### Request file

`http/<m>.http`. Open it in Rider or VS Code, pick the environment `local`, run the requests from top to bottom. Each request names its expected status.

### Clean up

<The stop command. Example: `./dev down`.>
