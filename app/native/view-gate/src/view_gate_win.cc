// Windows 身份验证（查看门禁 A 档）——最小 Node-API 实现。
//
// ## 这一步只解决一个问题
//
// Electron 的自编译内核能不能加载并成功调用 WinRT 的 Windows Hello？
// 如果不能，整个 A 档方案就得换路（见 docs/reports 里的讨论）。
//
// ## 为什么用这套 API
//
// 照 Chromium 156 的实际做法（不是猜的）：
//   chrome/browser/device_reauth/win/authenticator_win.cc:362
//     Win11+ → UserConsentVerifier（Windows Hello：PIN / 指纹 / 人脸）
//     Win10  → 降级到 CredUIPromptForWindowsCredentials（本文件暂不实现）
//
// `UserConsentVerifierInterop::RequestVerificationForWindowAsync` 需要传 HWND，
// 否则对话框不附着在窗口上（会跑到窗口后面）——Chromium 在同文件 :311 也是这么做的。
//
// ## 线程模型（照 Chromium :371-380 的注释）
//
// 「在后台线程调用会让 Windows Hello 对话框不附着到 UI、跑到窗口后面」。
// 所以：**在调用线程（Electron 主线程）发起**，但不阻塞——挂一个
// Completed 回调，结果经 `napi_threadsafe_function` 回到 JS 线程。
//
// 这一点很关键：阻塞主线程会让整个浏览器在对话框期间停摆（IPC、定时器全停）。

#include <node_api.h>

#include <windows.h>

#include <objbase.h>
#include <hstring.h>
#include <inspectable.h>
#include <roapi.h>

#include <UserConsentVerifierInterop.h>
#include <windows.foundation.h>
#include <windows.security.credentials.ui.h>
#include <wrl/client.h>
#include <wrl/implements.h>
#include <wrl/wrappers/corewrappers.h>

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

namespace {

using Microsoft::WRL::ComPtr;
using ABI::Windows::Foundation::AsyncStatus;
using ABI::Windows::Foundation::IAsyncOperation;
using ABI::Windows::Foundation::IAsyncOperationCompletedHandler;
using ABI::Windows::Security::Credentials::UI::IUserConsentVerifierStatics;
using ABI::Windows::Security::Credentials::UI::UserConsentVerificationResult;
using ABI::Windows::Security::Credentials::UI::UserConsentVerifierAvailability;

// 该符号在 SDK 里是 `extern const WCHAR[]`（不是 constexpr），
// 所以只能取指针，不能用于常量表达式。
const wchar_t* const kConsentClass =
    RuntimeClass_Windows_Security_Credentials_UI_UserConsentVerifier;

/**
 * 一次异步调用的上下文。
 *
 * 生命周期：JS 发起时 new，Completed 回调把它交给 threadsafe function，
 * JS 线程回调跑完后 delete。**只在这一个地方 delete**，避免重复释放。
 */
struct PendingCall {
  napi_threadsafe_function tsfn = nullptr;
  /** 成功时的业务值（可用性枚举 / 验证结果枚举）。 */
  int32_t value = -1;
  /** HRESULT（失败时用）。 */
  int32_t hr = S_OK;
  bool ok = false;
};

/** 在当前线程确保 COM 可用。已初始化时不动。 */
bool EnsureCom() {
  APTTYPE apartment = APTTYPE_CURRENT;
  APTTYPEQUALIFIER qualifier = APTTYPEQUALIFIER_NONE;
  if (SUCCEEDED(CoGetApartmentType(&apartment, &qualifier))) return true;

  // 没初始化：用 MTA。Electron 主线程通常是 STA（Chromium 初始化过），
  // 走不到这里；这条是给"宿主没初始化 COM"的情况兜底。
  const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  return SUCCEEDED(hr) || hr == RPC_E_CHANGED_MODE;
}

/** JS 线程上的回调：`(errStringOrNull, value, hr)`。 */
void CallJs(napi_env env, napi_value js_cb, void* /*context*/, void* data) {
  auto* call = static_cast<PendingCall*>(data);

  if (env != nullptr && js_cb != nullptr) {
    napi_value argv[3] = {};
    if (call->ok) {
      napi_get_null(env, &argv[0]);
    } else {
      char message[64] = {};
      _snprintf_s(message, sizeof(message), _TRUNCATE, "HRESULT 0x%08X",
                  static_cast<unsigned>(call->hr));
      napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &argv[0]);
    }
    napi_create_int32(env, call->value, &argv[1]);
    napi_create_int32(env, call->hr, &argv[2]);

    napi_value global = nullptr;
    napi_get_global(env, &global);
    napi_call_function(env, global, js_cb, 3, argv, nullptr);
  }

  if (call->tsfn != nullptr) {
    napi_release_threadsafe_function(call->tsfn, napi_tsfn_release);
  }
  delete call;
}

/** 把 Completed 回调接上；结果交给 threadsafe function。 */
template <typename TResult>
class CompletedHandler final
    : public Microsoft::WRL::RuntimeClass<
          Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>,
          IAsyncOperationCompletedHandler<TResult>> {
 public:
  explicit CompletedHandler(PendingCall* call) : call_(call) {}

  HRESULT STDMETHODCALLTYPE Invoke(IAsyncOperation<TResult>* operation,
                                   AsyncStatus status) override {
    TResult value{};
    if (status == AsyncStatus::Completed && operation != nullptr) {
      call_->hr = operation->GetResults(&value);
      call_->ok = SUCCEEDED(call_->hr);
      call_->value = call_->ok ? static_cast<int32_t>(value) : -1;
    } else {
      // Canceled / Error：都不是"用户验证通过"
      call_->hr = status == AsyncStatus::Canceled ? HRESULT_FROM_WIN32(ERROR_CANCELLED)
                                                  : E_FAIL;
      call_->ok = false;
    }
    napi_call_threadsafe_function(call_->tsfn, call_, napi_tsfn_blocking);
    return S_OK;
  }

 private:
  PendingCall* call_;
};

/** 取一个 threadsafe function，绑定到用户传入的回调。 */
napi_status MakeTsfn(napi_env env, napi_value callback, PendingCall* call,
                     const char* name) {
  napi_value resource_name = nullptr;
  napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &resource_name);
  return napi_create_threadsafe_function(env, callback, nullptr, resource_name,
                                         0, 1, nullptr, nullptr, nullptr, CallJs,
                                         &call->tsfn);
}

// ---------------------------------------------------------------------------
// checkAvailability(callback)
//
// 回答"这台机器能不能用 Windows Hello"。界面据此决定显示 Hello 还是
// 降级到自定义查看密码（C 档）。
// ---------------------------------------------------------------------------
napi_value CheckAvailability(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) {
    napi_throw_type_error(env, nullptr, "checkAvailability(callback) 需要回调");
    return nullptr;
  }

  auto* call = new PendingCall();
  if (MakeTsfn(env, argv[0], call, "viewGateAvailable") != napi_ok) {
    delete call;
    napi_throw_error(env, nullptr, "无法创建 threadsafe function");
    return nullptr;
  }

  HRESULT hr = S_OK;
  if (!EnsureCom()) {
    hr = E_FAIL;
  } else {
    ComPtr<IUserConsentVerifierStatics> statics;
    hr = RoGetActivationFactory(
        Microsoft::WRL::Wrappers::HStringReference(kConsentClass).Get(),
        IID_PPV_ARGS(&statics));
    if (SUCCEEDED(hr)) {
      ComPtr<IAsyncOperation<UserConsentVerifierAvailability>> operation;
      hr = statics->CheckAvailabilityAsync(&operation);
      if (SUCCEEDED(hr)) {
        auto handler = Microsoft::WRL::Make<CompletedHandler<UserConsentVerifierAvailability>>(call);
        hr = operation->put_Completed(handler.Get());
      }
    }
  }

  if (FAILED(hr)) {
    // 同步失败：直接回一次，别把 Promise 挂死。
    call->hr = static_cast<int32_t>(hr);
    call->ok = false;
    napi_call_threadsafe_function(call->tsfn, call, napi_tsfn_nonblocking);
  }

  napi_value undefined = nullptr;
  napi_get_undefined(env, &undefined);
  return undefined;
}

// ---------------------------------------------------------------------------
// verify(hwnd, message, callback)
//
// `hwnd` 接受 Buffer（`BrowserWindow.getNativeWindowHandle()` 的返回值）
// 或数字。传 HWND 是为了让对话框**附着在窗口上**（否则跑到窗口后面）。
// ---------------------------------------------------------------------------
bool ReadHwnd(napi_env env, napi_value value, HWND* out) {
  napi_valuetype type = napi_undefined;
  napi_typeof(env, value, &type);

  if (type == napi_number) {
    int64_t raw = 0;
    if (napi_get_value_int64(env, value, &raw) != napi_ok) return false;
    *out = reinterpret_cast<HWND>(static_cast<intptr_t>(raw));
    return true;
  }

  bool is_buffer = false;
  if (napi_is_buffer(env, value, &is_buffer) != napi_ok || !is_buffer) return false;

  void* data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, value, &data, &length) != napi_ok) return false;
  if (data == nullptr || length < sizeof(void*)) return false;

  void* raw = nullptr;
  memcpy(&raw, data, sizeof(void*));
  *out = reinterpret_cast<HWND>(raw);
  return true;
}

napi_value Verify(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 3) {
    napi_throw_type_error(env, nullptr, "verify(hwnd, message, callback) 需要三个参数");
    return nullptr;
  }

  HWND hwnd = nullptr;
  if (!ReadHwnd(env, argv[0], &hwnd)) {
    napi_throw_type_error(env, nullptr, "hwnd 必须是 Buffer 或数字");
    return nullptr;
  }

  size_t message_length = 0;
  napi_get_value_string_utf16(env, argv[1], nullptr, 0, &message_length);
  // **必须分配 length+1**：napi 写入时会带结尾 0。按 length 分配再按 length+1
  // 写入是越界写（我第一版就这么写的）。
  std::u16string message(message_length + 1, u'\0');
  napi_get_value_string_utf16(env, argv[1], message.data(), message_length + 1, &message_length);
  message.resize(message_length);

  auto* call = new PendingCall();
  if (MakeTsfn(env, argv[2], call, "viewGateVerify") != napi_ok) {
    delete call;
    napi_throw_error(env, nullptr, "无法创建 threadsafe function");
    return nullptr;
  }

  HRESULT hr = S_OK;
  if (!EnsureCom()) {
    hr = E_FAIL;
  } else {
    ComPtr<IUserConsentVerifierInterop> interop;
    hr = RoGetActivationFactory(
        Microsoft::WRL::Wrappers::HStringReference(kConsentClass).Get(),
        IID_PPV_ARGS(&interop));
    if (SUCCEEDED(hr)) {
      HSTRING hstring = nullptr;
      // Windows 上 wchar_t 与 char16_t 同为 16 位：直接转换，不做编码转换。
      hr = WindowsCreateString(reinterpret_cast<LPCWSTR>(message.c_str()),
                               static_cast<UINT32>(message.size()), &hstring);
      if (SUCCEEDED(hr)) {
        ComPtr<IAsyncOperation<UserConsentVerificationResult>> operation;
        hr = interop->RequestVerificationForWindowAsync(
            hwnd, hstring,
            __uuidof(IAsyncOperation<UserConsentVerificationResult>),
            reinterpret_cast<void**>(operation.GetAddressOf()));
        WindowsDeleteString(hstring);
        if (SUCCEEDED(hr)) {
          auto handler = Microsoft::WRL::Make<CompletedHandler<UserConsentVerificationResult>>(call);
          hr = operation->put_Completed(handler.Get());
        }
      }
    }
  }

  if (FAILED(hr)) {
    call->hr = static_cast<int32_t>(hr);
    call->ok = false;
    napi_call_threadsafe_function(call->tsfn, call, napi_tsfn_nonblocking);
  }

  napi_value undefined = nullptr;
  napi_get_undefined(env, &undefined);
  return undefined;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
      // 用 `napi_default_jsproperty`（writable|enumerable|configurable）：
      // `napi_default` 是不可枚举的，JS 侧 `Object.keys()` 会看不到这两个函数。
      {"checkAvailability", nullptr, CheckAvailability, nullptr, nullptr, nullptr,
       napi_default_jsproperty, nullptr},
      {"verify", nullptr, Verify, nullptr, nullptr, nullptr, napi_default_jsproperty,
       nullptr},
  };
  napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]),
                         properties);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
