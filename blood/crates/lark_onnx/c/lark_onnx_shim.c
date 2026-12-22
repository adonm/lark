#define _POSIX_C_SOURCE 200809L

#include <dlfcn.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* ---- Minimal ABI-exact ONNX Runtime C API v17 declarations ----------------
 * Verified slot-by-slot against Microsoft ONNX Runtime onnxruntime_c_api.h
 * tag v1.17.0 (slots 0..100, append-only across all ORT >= 1.17 releases).
 */

#define LARK_ORT_API_VERSION 17u

typedef struct OrtEnv OrtEnv;
typedef struct OrtStatus OrtStatus;
typedef struct OrtMemoryInfo OrtMemoryInfo;
typedef struct OrtSession OrtSession;
typedef struct OrtValue OrtValue;
typedef struct OrtRunOptions OrtRunOptions;
typedef struct OrtTypeInfo OrtTypeInfo;
typedef struct OrtTensorTypeAndShapeInfo OrtTensorTypeAndShapeInfo;
typedef struct OrtSessionOptions OrtSessionOptions;
typedef struct OrtAllocator OrtAllocator;

typedef enum {
    LARK_ONNX_TYPE_UNDEFINED = 0,
    LARK_ONNX_TYPE_FLOAT = 1,
    LARK_ONNX_TYPE_INT64 = 7
} LarkOnnxTensorElementDataType;

typedef enum {
    LARK_ORT_LOGGING_LEVEL_VERBOSE = 0,
    LARK_ORT_LOGGING_LEVEL_INFO = 1,
    LARK_ORT_LOGGING_LEVEL_WARNING = 2,
    LARK_ORT_LOGGING_LEVEL_ERROR = 3,
    LARK_ORT_LOGGING_LEVEL_FATAL = 4
} LarkOrtLoggingLevel;

typedef enum {
    LARK_ORT_DISABLE_ALL = 0,
    LARK_ORT_ENABLE_BASIC = 1,
    LARK_ORT_ENABLE_EXTENDED = 2,
    LARK_ORT_ENABLE_ALL = 99
} LarkGraphOptimizationLevel;

typedef enum {
    LARK_ORT_INVALID_ALLOCATOR = -1,
    LARK_ORT_DEVICE_ALLOCATOR = 0,
    LARK_ORT_ARENA_ALLOCATOR = 1
} LarkOrtAllocatorType;

typedef enum {
    LARK_ORT_MEM_TYPE_CPU_INPUT = -2,
    LARK_ORT_MEM_TYPE_CPU_OUTPUT = -1,
    LARK_ORT_MEM_TYPE_DEFAULT = 0
} LarkOrtMemType;

typedef void (*LarkOrtPadFn)(void);

typedef struct LarkOrtApiV17 {
    /* [0..2] */
    LarkOrtPadFn _pad_0; /* CreateStatus */
    LarkOrtPadFn _pad_1; /* GetErrorCode */
    const char* (*GetErrorMessage)(const OrtStatus* status);

    /* [3..6] */
    OrtStatus* (*CreateEnv)(LarkOrtLoggingLevel log_severity_level, const char* logid, OrtEnv** out);
    LarkOrtPadFn _pad_4;
    LarkOrtPadFn _pad_5;
    LarkOrtPadFn _pad_6;

    /* [7..10] */
    OrtStatus* (*CreateSession)(const OrtEnv* env, const char* model_path, const OrtSessionOptions* options, OrtSession** out);
    LarkOrtPadFn _pad_8;
    OrtStatus* (*Run)(
        OrtSession* session,
        const OrtRunOptions* run_options,
        const char* const* input_names,
        const OrtValue* const* inputs,
        size_t input_len,
        const char* const* output_names,
        size_t output_names_len,
        OrtValue** outputs);
    OrtStatus* (*CreateSessionOptions)(OrtSessionOptions** options);

    /* [11..22] */
    LarkOrtPadFn _pad_11;
    LarkOrtPadFn _pad_12;
    LarkOrtPadFn _pad_13;
    LarkOrtPadFn _pad_14;
    LarkOrtPadFn _pad_15;
    LarkOrtPadFn _pad_16;
    LarkOrtPadFn _pad_17;
    LarkOrtPadFn _pad_18;
    LarkOrtPadFn _pad_19;
    LarkOrtPadFn _pad_20;
    LarkOrtPadFn _pad_21;
    LarkOrtPadFn _pad_22;

    /* [23..25] */
    OrtStatus* (*SetSessionGraphOptimizationLevel)(OrtSessionOptions* options, LarkGraphOptimizationLevel level);
    OrtStatus* (*SetIntraOpNumThreads)(OrtSessionOptions* options, int intra_op_num_threads);
    OrtStatus* (*SetInterOpNumThreads)(OrtSessionOptions* options, int inter_op_num_threads);

    /* [26..29] */
    LarkOrtPadFn _pad_26;
    LarkOrtPadFn _pad_27;
    LarkOrtPadFn _pad_28;
    LarkOrtPadFn _pad_29;

    /* [30..31] */
    OrtStatus* (*SessionGetInputCount)(const OrtSession* session, size_t* out);
    OrtStatus* (*SessionGetOutputCount)(const OrtSession* session, size_t* out);

    /* [32..35] */
    LarkOrtPadFn _pad_32;
    LarkOrtPadFn _pad_33;
    LarkOrtPadFn _pad_34;
    LarkOrtPadFn _pad_35;

    /* [36..37] */
    OrtStatus* (*SessionGetInputName)(const OrtSession* session, size_t index, OrtAllocator* allocator, char** value);
    OrtStatus* (*SessionGetOutputName)(const OrtSession* session, size_t index, OrtAllocator* allocator, char** value);

    /* [38..48] */
    LarkOrtPadFn _pad_38;
    LarkOrtPadFn _pad_39;
    LarkOrtPadFn _pad_40;
    LarkOrtPadFn _pad_41;
    LarkOrtPadFn _pad_42;
    LarkOrtPadFn _pad_43;
    LarkOrtPadFn _pad_44;
    LarkOrtPadFn _pad_45;
    LarkOrtPadFn _pad_46;
    LarkOrtPadFn _pad_47;
    LarkOrtPadFn _pad_48;

    /* [49..51] */
    OrtStatus* (*CreateTensorWithDataAsOrtValue)(
        const OrtMemoryInfo* info,
        void* p_data,
        size_t p_data_len,
        const int64_t* shape,
        size_t shape_len,
        LarkOnnxTensorElementDataType type,
        OrtValue** out);
    OrtStatus* (*IsTensor)(const OrtValue* value, int* out);
    OrtStatus* (*GetTensorMutableData)(OrtValue* value, void** out);

    /* [52..63] */
    LarkOrtPadFn _pad_52;
    LarkOrtPadFn _pad_53;
    LarkOrtPadFn _pad_54;
    LarkOrtPadFn _pad_55;
    LarkOrtPadFn _pad_56;
    LarkOrtPadFn _pad_57;
    LarkOrtPadFn _pad_58;
    LarkOrtPadFn _pad_59;
    LarkOrtPadFn _pad_60;
    LarkOrtPadFn _pad_61;
    LarkOrtPadFn _pad_62;
    LarkOrtPadFn _pad_63;

    /* [64..65] */
    OrtStatus* (*GetTensorShapeElementCount)(const OrtTensorTypeAndShapeInfo* info, size_t* out);
    OrtStatus* (*GetTensorTypeAndShape)(const OrtValue* value, OrtTensorTypeAndShapeInfo** out);

    /* [66..68] */
    LarkOrtPadFn _pad_66;
    LarkOrtPadFn _pad_67;
    LarkOrtPadFn _pad_68;

    /* [69] */
    OrtStatus* (*CreateCpuMemoryInfo)(LarkOrtAllocatorType type, LarkOrtMemType mem_type, OrtMemoryInfo** out);

    /* [70..75] */
    LarkOrtPadFn _pad_70;
    LarkOrtPadFn _pad_71;
    LarkOrtPadFn _pad_72;
    LarkOrtPadFn _pad_73;
    LarkOrtPadFn _pad_74;
    LarkOrtPadFn _pad_75;

    /* [76..78] */
    OrtStatus* (*AllocatorFree)(OrtAllocator* ort_allocator, void* p);
    LarkOrtPadFn _pad_77;
    OrtStatus* (*GetAllocatorWithDefaultOptions)(OrtAllocator** out);

    /* [79..91] */
    LarkOrtPadFn _pad_79;
    LarkOrtPadFn _pad_80;
    LarkOrtPadFn _pad_81;
    LarkOrtPadFn _pad_82;
    LarkOrtPadFn _pad_83;
    LarkOrtPadFn _pad_84;
    LarkOrtPadFn _pad_85;
    LarkOrtPadFn _pad_86;
    LarkOrtPadFn _pad_87;
    LarkOrtPadFn _pad_88;
    LarkOrtPadFn _pad_89;
    LarkOrtPadFn _pad_90;
    LarkOrtPadFn _pad_91;

    /* [92..100] */
    void (*ReleaseEnv)(OrtEnv* input);
    void (*ReleaseStatus)(OrtStatus* input);
    void (*ReleaseMemoryInfo)(OrtMemoryInfo* input);
    void (*ReleaseSession)(OrtSession* input);
    void (*ReleaseValue)(OrtValue* input);
    void (*ReleaseRunOptions)(OrtRunOptions* input);
    void (*ReleaseTypeInfo)(OrtTypeInfo* input);
    void (*ReleaseTensorTypeAndShapeInfo)(OrtTensorTypeAndShapeInfo* input);
    void (*ReleaseSessionOptions)(OrtSessionOptions* input);
} LarkOrtApiV17;

/* Compile-time verification of every OrtApi slot index against v1.17.0 ABI. */
#define LARK_ASSERT_SLOT(field, idx) \
    _Static_assert(offsetof(LarkOrtApiV17, field) == (size_t)(idx) * sizeof(LarkOrtPadFn), \
                   "OrtApi slot mismatch for " #field)

LARK_ASSERT_SLOT(GetErrorMessage, 2);
LARK_ASSERT_SLOT(CreateEnv, 3);
LARK_ASSERT_SLOT(CreateSession, 7);
LARK_ASSERT_SLOT(Run, 9);
LARK_ASSERT_SLOT(CreateSessionOptions, 10);
LARK_ASSERT_SLOT(SetSessionGraphOptimizationLevel, 23);
LARK_ASSERT_SLOT(SetIntraOpNumThreads, 24);
LARK_ASSERT_SLOT(SetInterOpNumThreads, 25);
LARK_ASSERT_SLOT(SessionGetInputCount, 30);
LARK_ASSERT_SLOT(SessionGetOutputCount, 31);
LARK_ASSERT_SLOT(SessionGetInputName, 36);
LARK_ASSERT_SLOT(SessionGetOutputName, 37);
LARK_ASSERT_SLOT(CreateTensorWithDataAsOrtValue, 49);
LARK_ASSERT_SLOT(IsTensor, 50);
LARK_ASSERT_SLOT(GetTensorMutableData, 51);
LARK_ASSERT_SLOT(GetTensorShapeElementCount, 64);
LARK_ASSERT_SLOT(GetTensorTypeAndShape, 65);
LARK_ASSERT_SLOT(CreateCpuMemoryInfo, 69);
LARK_ASSERT_SLOT(AllocatorFree, 76);
LARK_ASSERT_SLOT(GetAllocatorWithDefaultOptions, 78);
LARK_ASSERT_SLOT(ReleaseEnv, 92);
LARK_ASSERT_SLOT(ReleaseStatus, 93);
LARK_ASSERT_SLOT(ReleaseMemoryInfo, 94);
LARK_ASSERT_SLOT(ReleaseSession, 95);
LARK_ASSERT_SLOT(ReleaseValue, 96);
LARK_ASSERT_SLOT(ReleaseTensorTypeAndShapeInfo, 99);
LARK_ASSERT_SLOT(ReleaseSessionOptions, 100);

#undef LARK_ASSERT_SLOT

typedef struct LarkOrtApiBase {
    const LarkOrtApiV17* (*GetApi)(uint32_t version);
    const char* (*GetVersionString)(void);
} LarkOrtApiBase;

typedef const LarkOrtApiBase* (*LarkOrtGetApiBaseFn)(void);

/* ---- Error formatting helpers ------------------------------------------- */

static void set_err(char* err_buf, size_t err_cap, const char* msg) {
    if (err_buf == NULL || err_cap == 0) {
        return;
    }
    (void)snprintf(err_buf, err_cap, "%s", msg != NULL ? msg : "unknown error");
}

static void set_ort_err(
    const LarkOrtApiV17* api,
    OrtStatus* status,
    char* err_buf,
    size_t err_cap,
    const char* prefix) {
    const char* detail = (api != NULL && status != NULL) ? api->GetErrorMessage(status) : "unknown ORT error";
    if (err_buf != NULL && err_cap > 0) {
        if (prefix != NULL && prefix[0] != '\0') {
            (void)snprintf(err_buf, err_cap, "%s: %s", prefix, detail != NULL ? detail : "unknown");
        } else {
            (void)snprintf(err_buf, err_cap, "%s", detail != NULL ? detail : "unknown");
        }
    }
    if (api != NULL && status != NULL) {
        api->ReleaseStatus(status);
    }
}

/* ---- Process-wide cached ORT runtime & OrtEnv --------------------------- */

typedef struct {
    void* dl_handle;
    const LarkOrtApiV17* api;
    OrtEnv* env;
    char loaded_path[1024];
} LarkOrtGlobal;

static pthread_mutex_t g_ort_mu = PTHREAD_MUTEX_INITIALIZER;
static LarkOrtGlobal g_ort = { NULL, NULL, NULL, {0} };

static const LarkOrtApiV17* try_dlopen_path(const char* path, void** out_handle, char* err_buf, size_t err_cap) {
    if (path == NULL || path[0] == '\0') {
        return NULL;
    }
    void* h = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (h == NULL) {
        const char* dl_err = dlerror();
        set_err(err_buf, err_cap, dl_err != NULL ? dl_err : "dlopen failed");
        return NULL;
    }
    void* sym = dlsym(h, "OrtGetApiBase");
    if (sym == NULL) {
        set_err(err_buf, err_cap, "dlsym(OrtGetApiBase) failed");
        (void)dlclose(h);
        return NULL;
    }
    LarkOrtGetApiBaseFn get_base = NULL;
    memcpy(&get_base, &sym, sizeof(get_base));
    const LarkOrtApiBase* base = get_base();
    if (base == NULL || base->GetApi == NULL) {
        set_err(err_buf, err_cap, "OrtGetApiBase returned NULL");
        (void)dlclose(h);
        return NULL;
    }
    const LarkOrtApiV17* api = base->GetApi(LARK_ORT_API_VERSION);
    if (api == NULL) {
        set_err(err_buf, err_cap, "ONNX Runtime does not support API v17");
        (void)dlclose(h);
        return NULL;
    }
    *out_handle = h;
    return api;
}

static int ensure_ort_loaded_locked(const char* lib_path, char* err_buf, size_t err_cap) {
    if (g_ort.api != NULL && g_ort.env != NULL) {
        if (lib_path == NULL || lib_path[0] == '\0' || strcmp(g_ort.loaded_path, lib_path) == 0) {
            return 1;
        }
        /* Different explicit lib_path requested after default runtime loaded: check if readable. */
        void* probe_handle = NULL;
        const LarkOrtApiV17* probe_api = try_dlopen_path(lib_path, &probe_handle, err_buf, err_cap);
        if (probe_api == NULL) {
            return 0;
        }
        /* Keep cached global env/api since ORT runtime is already loaded in process. */
        return 1;
    }

    const char* candidates[6];
    char home_candidate[1024];
    char repo_candidate[1024];
    size_t n_cand = 0;

    if (lib_path != NULL && lib_path[0] != '\0') {
        candidates[n_cand++] = lib_path;
    } else {
        const char* env_lib = getenv("LARK_ORT_LIB");
        if (env_lib != NULL && env_lib[0] != '\0') {
            candidates[n_cand++] = env_lib;
        }
        const char* home = getenv("HOME");
        if (home != NULL && home[0] != '\0') {
#ifdef __APPLE__
            int w = snprintf(home_candidate, sizeof(home_candidate), "%s/.local/share/lark/lib/libonnxruntime.dylib", home);
#else
            int w = snprintf(home_candidate, sizeof(home_candidate), "%s/.local/share/lark/lib/libonnxruntime.so.1", home);
#endif
            if (w > 0 && (size_t)w < sizeof(home_candidate)) {
                candidates[n_cand++] = home_candidate;
            }
        }
#ifndef __APPLE__
        const char* repo = getenv("LARK_REPO_DIR");
        if (repo != NULL && repo[0] != '\0') {
            int rw = snprintf(repo_candidate, sizeof(repo_candidate), "%s/brain/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so.1", repo);
            if (rw > 0 && (size_t)rw < sizeof(repo_candidate)) {
                candidates[n_cand++] = repo_candidate;
            }
        }
        candidates[n_cand++] = "libonnxruntime.so.1";
#else
        (void)repo_candidate;
        candidates[n_cand++] = "libonnxruntime.dylib";
#endif
    }

    void* dl_handle = NULL;
    const LarkOrtApiV17* api = NULL;
    const char* chosen = NULL;
    char last_err[512];
    last_err[0] = '\0';

    for (size_t i = 0; i < n_cand; i++) {
        api = try_dlopen_path(candidates[i], &dl_handle, last_err, sizeof(last_err));
        if (api != NULL) {
            chosen = candidates[i];
            break;
        }
    }

    if (api == NULL) {
        if (last_err[0] != '\0') {
            set_err(err_buf, err_cap, last_err);
        } else {
            set_err(err_buf, err_cap, "libonnxruntime not found");
        }
        return 0;
    }

    OrtEnv* env = NULL;
    OrtStatus* st = api->CreateEnv(LARK_ORT_LOGGING_LEVEL_ERROR, "lark_onnx", &env);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "OrtCreateEnv failed");
        return 0;
    }

    g_ort.dl_handle = dl_handle;
    g_ort.api = api;
    g_ort.env = env;
    if (chosen != NULL) {
        (void)snprintf(g_ort.loaded_path, sizeof(g_ort.loaded_path), "%s", chosen);
    }
    return 1;
}

int lark_ort_available(const char* lib_path) {
    char err_buf[256];
    err_buf[0] = '\0';
    pthread_mutex_lock(&g_ort_mu);
    int ok = ensure_ort_loaded_locked(lib_path, err_buf, sizeof(err_buf));
    pthread_mutex_unlock(&g_ort_mu);
    return ok;
}

/* ---- Silero VAD v6.3 ---------------------------------------------------- */

#define LARK_SILERO_INPUT_LEN 576u
#define LARK_SILERO_STATE_LEN 256u
#define LARK_SILERO_SAMPLE_RATE 16000

typedef struct {
    const LarkOrtApiV17* api;
    OrtSession* session;
    OrtMemoryInfo* mem_info;
    OrtValue* sr_tensor;
    int64_t sr_value;
    pthread_mutex_t mu;
} LarkSileroHandle;

void* lark_ort_silero_open(const char* lib_path, const char* model_path, char* err_buf, size_t err_cap) {
    if (model_path == NULL || model_path[0] == '\0') {
        set_err(err_buf, err_cap, "silero model_path is empty");
        return NULL;
    }

    pthread_mutex_lock(&g_ort_mu);
    if (!ensure_ort_loaded_locked(lib_path, err_buf, err_cap)) {
        pthread_mutex_unlock(&g_ort_mu);
        return NULL;
    }
    const LarkOrtApiV17* api = g_ort.api;
    OrtEnv* env = g_ort.env;
    pthread_mutex_unlock(&g_ort_mu);

    OrtSessionOptions* opts = NULL;
    OrtStatus* st = api->CreateSessionOptions(&opts);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "CreateSessionOptions");
        return NULL;
    }

    st = api->SetIntraOpNumThreads(opts, 1);
    if (st == NULL) st = api->SetInterOpNumThreads(opts, 1);
    if (st == NULL) st = api->SetSessionGraphOptimizationLevel(opts, LARK_ORT_ENABLE_ALL);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "configure Silero session options");
        api->ReleaseSessionOptions(opts);
        return NULL;
    }

    OrtSession* session = NULL;
    st = api->CreateSession(env, model_path, opts, &session);
    api->ReleaseSessionOptions(opts);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "CreateSession(silero)");
        return NULL;
    }

    OrtMemoryInfo* mem_info = NULL;
    st = api->CreateCpuMemoryInfo(LARK_ORT_ARENA_ALLOCATOR, LARK_ORT_MEM_TYPE_DEFAULT, &mem_info);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "CreateCpuMemoryInfo");
        api->ReleaseSession(session);
        return NULL;
    }

    LarkSileroHandle* h = (LarkSileroHandle*)calloc(1, sizeof(LarkSileroHandle));
    if (h == NULL) {
        set_err(err_buf, err_cap, "out of memory allocating Silero handle");
        api->ReleaseMemoryInfo(mem_info);
        api->ReleaseSession(session);
        return NULL;
    }

    h->api = api;
    h->session = session;
    h->mem_info = mem_info;
    h->sr_value = LARK_SILERO_SAMPLE_RATE;

    st = api->CreateTensorWithDataAsOrtValue(
        mem_info,
        &h->sr_value,
        sizeof(h->sr_value),
        NULL,
        0,
        LARK_ONNX_TYPE_INT64,
        &h->sr_tensor);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "CreateTensor(sr)");
        api->ReleaseMemoryInfo(mem_info);
        api->ReleaseSession(session);
        free(h);
        return NULL;
    }

    if (pthread_mutex_init(&h->mu, NULL) != 0) {
        set_err(err_buf, err_cap, "pthread_mutex_init failed");
        api->ReleaseValue(h->sr_tensor);
        api->ReleaseMemoryInfo(mem_info);
        api->ReleaseSession(session);
        free(h);
        return NULL;
    }

    return (void*)h;
}

static size_t tensor_element_count(const LarkOrtApiV17* api, const OrtValue* val) {
    if (val == NULL) return 0;
    OrtTensorTypeAndShapeInfo* info = NULL;
    OrtStatus* st = api->GetTensorTypeAndShape(val, &info);
    if (st != NULL) {
        api->ReleaseStatus(st);
        return 0;
    }
    size_t count = 0;
    st = api->GetTensorShapeElementCount(info, &count);
    api->ReleaseTensorTypeAndShapeInfo(info);
    if (st != NULL) {
        api->ReleaseStatus(st);
        return 0;
    }
    return count;
}

float lark_ort_silero_step(void* handle, const float* input576, float* state256) {
    if (handle == NULL || input576 == NULL || state256 == NULL) {
        return -1.0f;
    }
    LarkSileroHandle* h = (LarkSileroHandle*)handle;
    const LarkOrtApiV17* api = h->api;

    float in_buf[LARK_SILERO_INPUT_LEN];
    memcpy(in_buf, input576, sizeof(in_buf));

    const int64_t in_shape[2] = { 1, (int64_t)LARK_SILERO_INPUT_LEN };
    const int64_t state_shape[3] = { 2, 1, 128 };

    pthread_mutex_lock(&h->mu);

    OrtValue* in_val = NULL;
    OrtValue* state_val = NULL;
    OrtValue* outputs[2] = { NULL, NULL };
    float prob = -1.0f;

    OrtStatus* st = api->CreateTensorWithDataAsOrtValue(
        h->mem_info,
        in_buf,
        sizeof(in_buf),
        in_shape,
        2,
        LARK_ONNX_TYPE_FLOAT,
        &in_val);
    if (st != NULL) {
        api->ReleaseStatus(st);
        goto cleanup;
    }

    st = api->CreateTensorWithDataAsOrtValue(
        h->mem_info,
        state256,
        LARK_SILERO_STATE_LEN * sizeof(float),
        state_shape,
        3,
        LARK_ONNX_TYPE_FLOAT,
        &state_val);
    if (st != NULL) {
        api->ReleaseStatus(st);
        goto cleanup;
    }

    const char* input_names[3] = { "input", "state", "sr" };
    const OrtValue* inputs[3] = { in_val, state_val, h->sr_tensor };
    const char* output_names[2] = { "output", "stateN" };

    st = api->Run(h->session, NULL, input_names, inputs, 3, output_names, 2, outputs);
    if (st != NULL) {
        api->ReleaseStatus(st);
        goto cleanup;
    }

    if (outputs[0] == NULL || outputs[1] == NULL) {
        goto cleanup;
    }
    if (tensor_element_count(api, outputs[0]) < 1 ||
        tensor_element_count(api, outputs[1]) < LARK_SILERO_STATE_LEN) {
        goto cleanup;
    }

    void* out_ptr = NULL;
    st = api->GetTensorMutableData(outputs[0], &out_ptr);
    if (st != NULL || out_ptr == NULL) {
        if (st != NULL) api->ReleaseStatus(st);
        goto cleanup;
    }

    void* state_n_ptr = NULL;
    st = api->GetTensorMutableData(outputs[1], &state_n_ptr);
    if (st != NULL || state_n_ptr == NULL) {
        if (st != NULL) api->ReleaseStatus(st);
        goto cleanup;
    }

    prob = ((const float*)out_ptr)[0];
    memcpy(state256, state_n_ptr, LARK_SILERO_STATE_LEN * sizeof(float));

cleanup:
    if (outputs[1] != NULL) api->ReleaseValue(outputs[1]);
    if (outputs[0] != NULL) api->ReleaseValue(outputs[0]);
    if (state_val != NULL) api->ReleaseValue(state_val);
    if (in_val != NULL) api->ReleaseValue(in_val);
    pthread_mutex_unlock(&h->mu);
    return prob;
}

void lark_ort_silero_close(void* handle) {
    if (handle == NULL) {
        return;
    }
    LarkSileroHandle* h = (LarkSileroHandle*)handle;
    const LarkOrtApiV17* api = h->api;

    pthread_mutex_lock(&h->mu);
    if (h->sr_tensor != NULL) {
        api->ReleaseValue(h->sr_tensor);
        h->sr_tensor = NULL;
    }
    if (h->mem_info != NULL) {
        api->ReleaseMemoryInfo(h->mem_info);
        h->mem_info = NULL;
    }
    if (h->session != NULL) {
        api->ReleaseSession(h->session);
        h->session = NULL;
    }
    pthread_mutex_unlock(&h->mu);
    pthread_mutex_destroy(&h->mu);
    free(h);
}

/* ---- Smart Turn v3.2 ---------------------------------------------------- */

#define LARK_SMART_TURN_MELS 80u
#define LARK_SMART_TURN_FRAMES 800u
#define LARK_SMART_TURN_MEL_LEN (LARK_SMART_TURN_MELS * LARK_SMART_TURN_FRAMES)

typedef struct {
    const LarkOrtApiV17* api;
    OrtSession* session;
    OrtMemoryInfo* mem_info;
    char* in_name;
    char* out_name;
    float* mel_buf;
    pthread_mutex_t mu;
} LarkSmartTurnHandle;

static char* dup_cstr(const char* src) {
    if (src == NULL) return NULL;
    size_t len = strlen(src);
    char* dst = (char*)malloc(len + 1);
    if (dst == NULL) return NULL;
    memcpy(dst, src, len + 1);
    return dst;
}

static int default_smart_turn_threads(void) {
    long n = sysconf(_SC_NPROCESSORS_ONLN);
    if (n < 1) return 1;
    if (n > 4) return 4;
    return (int)n;
}

void* lark_ort_smart_turn_open(const char* lib_path, const char* model_path, char* err_buf, size_t err_cap) {
    if (model_path == NULL || model_path[0] == '\0') {
        set_err(err_buf, err_cap, "smart-turn model_path is empty");
        return NULL;
    }

    pthread_mutex_lock(&g_ort_mu);
    if (!ensure_ort_loaded_locked(lib_path, err_buf, err_cap)) {
        pthread_mutex_unlock(&g_ort_mu);
        return NULL;
    }
    const LarkOrtApiV17* api = g_ort.api;
    OrtEnv* env = g_ort.env;
    pthread_mutex_unlock(&g_ort_mu);

    OrtSessionOptions* opts = NULL;
    OrtStatus* st = api->CreateSessionOptions(&opts);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "CreateSessionOptions");
        return NULL;
    }

    st = api->SetIntraOpNumThreads(opts, default_smart_turn_threads());
    if (st == NULL) st = api->SetInterOpNumThreads(opts, 1);
    if (st == NULL) st = api->SetSessionGraphOptimizationLevel(opts, LARK_ORT_ENABLE_ALL);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "configure Smart Turn session options");
        api->ReleaseSessionOptions(opts);
        return NULL;
    }

    OrtSession* session = NULL;
    st = api->CreateSession(env, model_path, opts, &session);
    api->ReleaseSessionOptions(opts);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "CreateSession(smart-turn)");
        return NULL;
    }

    size_t in_count = 0;
    size_t out_count = 0;
    st = api->SessionGetInputCount(session, &in_count);
    if (st == NULL) st = api->SessionGetOutputCount(session, &out_count);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "query Smart Turn IO count");
        api->ReleaseSession(session);
        return NULL;
    }
    if (in_count < 1 || out_count < 1) {
        set_err(err_buf, err_cap, "smart-turn model has no inputs or outputs");
        api->ReleaseSession(session);
        return NULL;
    }

    OrtAllocator* alloc = NULL;
    st = api->GetAllocatorWithDefaultOptions(&alloc);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "GetAllocatorWithDefaultOptions");
        api->ReleaseSession(session);
        return NULL;
    }

    char* ort_in_name = NULL;
    char* ort_out_name = NULL;
    st = api->SessionGetInputName(session, 0, alloc, &ort_in_name);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "SessionGetInputName");
        api->ReleaseSession(session);
        return NULL;
    }
    st = api->SessionGetOutputName(session, 0, alloc, &ort_out_name);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "SessionGetOutputName");
        OrtStatus* f1 = api->AllocatorFree(alloc, ort_in_name);
        if (f1 != NULL) api->ReleaseStatus(f1);
        api->ReleaseSession(session);
        return NULL;
    }

    char* in_name = dup_cstr(ort_in_name);
    char* out_name = dup_cstr(ort_out_name);
    OrtStatus* f1 = api->AllocatorFree(alloc, ort_in_name);
    if (f1 != NULL) api->ReleaseStatus(f1);
    OrtStatus* f2 = api->AllocatorFree(alloc, ort_out_name);
    if (f2 != NULL) api->ReleaseStatus(f2);

    if (in_name == NULL || out_name == NULL) {
        set_err(err_buf, err_cap, "out of memory copying Smart Turn IO names");
        free(in_name);
        free(out_name);
        api->ReleaseSession(session);
        return NULL;
    }

    OrtMemoryInfo* mem_info = NULL;
    st = api->CreateCpuMemoryInfo(LARK_ORT_ARENA_ALLOCATOR, LARK_ORT_MEM_TYPE_DEFAULT, &mem_info);
    if (st != NULL) {
        set_ort_err(api, st, err_buf, err_cap, "CreateCpuMemoryInfo");
        free(in_name);
        free(out_name);
        api->ReleaseSession(session);
        return NULL;
    }

    float* mel_buf = (float*)malloc(LARK_SMART_TURN_MEL_LEN * sizeof(float));
    LarkSmartTurnHandle* h = (LarkSmartTurnHandle*)calloc(1, sizeof(LarkSmartTurnHandle));
    if (mel_buf == NULL || h == NULL) {
        set_err(err_buf, err_cap, "out of memory allocating Smart Turn handle");
        free(mel_buf);
        free(h);
        api->ReleaseMemoryInfo(mem_info);
        free(in_name);
        free(out_name);
        api->ReleaseSession(session);
        return NULL;
    }

    h->api = api;
    h->session = session;
    h->mem_info = mem_info;
    h->in_name = in_name;
    h->out_name = out_name;
    h->mel_buf = mel_buf;

    if (pthread_mutex_init(&h->mu, NULL) != 0) {
        set_err(err_buf, err_cap, "pthread_mutex_init failed");
        free(mel_buf);
        api->ReleaseMemoryInfo(mem_info);
        free(in_name);
        free(out_name);
        api->ReleaseSession(session);
        free(h);
        return NULL;
    }

    return (void*)h;
}

float lark_ort_smart_turn_predict(void* handle, const float* mel_80x800) {
    if (handle == NULL || mel_80x800 == NULL) {
        return -1.0f;
    }
    LarkSmartTurnHandle* h = (LarkSmartTurnHandle*)handle;
    const LarkOrtApiV17* api = h->api;

    const int64_t shape[3] = { 1, (int64_t)LARK_SMART_TURN_MELS, (int64_t)LARK_SMART_TURN_FRAMES };

    pthread_mutex_lock(&h->mu);

    memcpy(h->mel_buf, mel_80x800, LARK_SMART_TURN_MEL_LEN * sizeof(float));

    OrtValue* in_val = NULL;
    OrtValue* out_val = NULL;
    float prob = -1.0f;

    OrtStatus* st = api->CreateTensorWithDataAsOrtValue(
        h->mem_info,
        h->mel_buf,
        LARK_SMART_TURN_MEL_LEN * sizeof(float),
        shape,
        3,
        LARK_ONNX_TYPE_FLOAT,
        &in_val);
    if (st != NULL) {
        api->ReleaseStatus(st);
        goto cleanup;
    }

    const char* input_names[1] = { h->in_name };
    const OrtValue* inputs[1] = { in_val };
    const char* output_names[1] = { h->out_name };

    st = api->Run(h->session, NULL, input_names, inputs, 1, output_names, 1, &out_val);
    if (st != NULL) {
        api->ReleaseStatus(st);
        goto cleanup;
    }

    if (out_val == NULL || tensor_element_count(api, out_val) < 1) {
        goto cleanup;
    }

    void* out_ptr = NULL;
    st = api->GetTensorMutableData(out_val, &out_ptr);
    if (st != NULL || out_ptr == NULL) {
        if (st != NULL) api->ReleaseStatus(st);
        goto cleanup;
    }

    prob = ((const float*)out_ptr)[0];

cleanup:
    if (out_val != NULL) api->ReleaseValue(out_val);
    if (in_val != NULL) api->ReleaseValue(in_val);
    pthread_mutex_unlock(&h->mu);
    return prob;
}

void lark_ort_smart_turn_close(void* handle) {
    if (handle == NULL) {
        return;
    }
    LarkSmartTurnHandle* h = (LarkSmartTurnHandle*)handle;
    const LarkOrtApiV17* api = h->api;

    pthread_mutex_lock(&h->mu);
    if (h->mem_info != NULL) {
        api->ReleaseMemoryInfo(h->mem_info);
        h->mem_info = NULL;
    }
    if (h->session != NULL) {
        api->ReleaseSession(h->session);
        h->session = NULL;
    }
    free(h->in_name);
    h->in_name = NULL;
    free(h->out_name);
    h->out_name = NULL;
    free(h->mel_buf);
    h->mel_buf = NULL;
    pthread_mutex_unlock(&h->mu);
    pthread_mutex_destroy(&h->mu);
    free(h);
}
