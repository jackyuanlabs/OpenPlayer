# --- Generated protobuf / gRPC code ----------------------------------------------------------
set(OPENPLAYER_PROTO_FILES "${OPENPLAYER_PROTO_DIR}/openplayer/v1/render.proto")

set(PROTO_GEN_DIR "${CMAKE_CURRENT_BINARY_DIR}/gen")
file(MAKE_DIRECTORY "${PROTO_GEN_DIR}")

add_library(openplayer_proto STATIC ${OPENPLAYER_PROTO_FILES})
protobuf_generate(
  TARGET openplayer_proto
  LANGUAGE cpp
  IMPORT_DIRS "${OPENPLAYER_PROTO_DIR}"
  PROTOC_OUT_DIR "${PROTO_GEN_DIR}")
protobuf_generate(
  TARGET openplayer_proto
  LANGUAGE grpc
  GENERATE_EXTENSIONS .grpc.pb.h .grpc.pb.cc
  PLUGIN "protoc-gen-grpc=\$<TARGET_FILE:gRPC::grpc_cpp_plugin>"
  IMPORT_DIRS "${OPENPLAYER_PROTO_DIR}"
  PROTOC_OUT_DIR "${PROTO_GEN_DIR}")
# Generated code is not ours to lint; SYSTEM also silences warnings in consumers.
target_include_directories(openplayer_proto SYSTEM PUBLIC "${PROTO_GEN_DIR}")
target_link_libraries(openplayer_proto PUBLIC protobuf::libprotobuf gRPC::grpc++)
if(MSVC)
  target_compile_options(openplayer_proto PRIVATE /W0)
endif()

# --- Shared helpers (platform layer, logging, time) ------------------------------------------
add_library(openplayer_common STATIC
  src/Util.cpp
  src/Platform_win.cpp)
target_include_directories(openplayer_common PUBLIC include)
target_link_libraries(openplayer_common PUBLIC openplayer_proto spdlog::spdlog)
target_compile_definitions(openplayer_common PUBLIC OPENPLAYER_VERSION="${PROJECT_VERSION}")
