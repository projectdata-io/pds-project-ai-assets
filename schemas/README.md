# Schemas

Store machine-readable schemas for shared asset metadata, manifests, test fixtures, and compatibility declarations here. Product entity schemas remain owned by the PDS Project AI API and MCP contract.

`mcp-tool-definitions.json` is the MCP `tools/list` definition snapshot used to generate pinned Teams packages. Refresh it from the connector's `MCP_DISCOVERY_TOOLS` whenever server tool names, descriptions, annotations, or input schemas change; keep `mcp-tools.json` scopes in sync.