{
  "targets": [
    {
      "target_name": "view_gate_win",
      "sources": ["src/view_gate_win.cc"],
      "defines": [
        "NAPI_VERSION=8",
        "UNICODE",
        "_UNICODE",
        "WIN32_LEAN_AND_MEAN"
      ],
      "libraries": [
        "runtimeobject.lib",
        "windowsapp.lib"
      ],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "ExceptionHandling": 1,
          "AdditionalOptions": [
            "/permissive-",
            "/Zc:__cplusplus",
            "/utf-8"
          ]
        }
      }
    }
  ]
}
