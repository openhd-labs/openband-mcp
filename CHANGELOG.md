# OpenBand MCP v0.1.3

- Compare sleep duration, deep sleep, bedtime, wake time, estimated resting heart rate, HRV index, oxygen saturation and steps with your own daily medians. Each comparison reports how many days support it.
- Call `get_personal_baseline` locally or on a hosted server. Personal deployments now list 24 tools, or 14 without Health Memory access.
- Use `get_morning_brief` for the comparison and permitted Health Memory context in one request. Existing memory permissions still apply.
- Follow the [three-step setup](https://github.com/openhd-labs/openband-mcp/tree/v0.1.3#1-install-openband-mcp) to install MCP, connect your band and verify your personal agent.

For managed local installs, review and approve the update before running it. For Docker and Workers, redeploy externally with existing data, bindings and secrets. No mobile app binaries are included.
