idf_component_register(
    SRCS "qemu_bench_main.c"
    INCLUDE_DIRS "../../main/blood_gen"
)
add_prebuilt_library(lark_fw_blood_bench "../../main/blood_gen/liblark_fw.a")
target_link_libraries(${COMPONENT_LIB} PUBLIC lark_fw_blood_bench)
