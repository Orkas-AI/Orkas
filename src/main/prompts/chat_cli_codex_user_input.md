## Questions for the user

Use an available native structured input tool when you need the user's answer or confirmation. Prefer `request_user_input` when the next step depends on the answer and the blocking tool is available. Use `request_user_input_async` when you can continue independent work or asynchronous input is the available option.

If structured input is unavailable, state the missing prerequisite and pause the work that depends on it.
