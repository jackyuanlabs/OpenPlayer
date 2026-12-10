add_executable(openplayer_tests
  SourceOptionsTest.cpp
  WebRtcOutputTest.cpp)
target_link_libraries(openplayer_tests PRIVATE openplayer_render_core GTest::gtest GTest::gtest_main)

include(GoogleTest)
gtest_discover_tests(openplayer_tests DISCOVERY_TIMEOUT 60)

# Manual / end-to-end tool: pulls a WHEP endpoint and reports what arrives.
add_executable(whep-probe tools/whep_probe.cpp)
target_link_libraries(whep-probe PRIVATE openplayer_render_core)
