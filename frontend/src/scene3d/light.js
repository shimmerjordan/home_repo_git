// 光照预算和底色: 完整画质 (pipeline.js) 和省电画质 (lite.js) 共用, 两边画出来才是同一间屋子。
import * as THREE from 'three'

export const BACKDROP = '#e6e2da'

// 光照预算 (单位 π: 水平面照度为 1π 时, 画面亮度正好等于材质自己的反照率)。
export const LIGHT = {
  sunDir: new THREE.Vector3(-0.45, 0.78, 0.6).normalize(),   // 从左前上方来: 正面亮、右侧面落在阴影里, 体积感最好
  sunColor: '#fff0e0', sun: 0.52,
  skyColor: '#eef3ff', sky: 0.42,
  fill: 0.2,                                                 // 光在屋里来回弹的那部分, 只按遮蔽压暗
  liveTop: 0.16, liveFill: 0.4,                              // 直接画面: 用这两样顶替天光
  sunSize: 0.045,                                            // 太阳角半径 (弧度)。比真太阳大, 影子边缘更柔
  low: 1.7,                                                  // 天光偏向低处的程度: 1 = 均匀的天空, 越大竖直面越亮 (像四周有窗)
}
