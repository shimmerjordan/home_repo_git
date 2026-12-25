/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{vue,js}'],
  theme: {
    extend: {
      colors: {
        // 中性灰, 取代默认偏蓝的 slate: 3D 画面是暖灰底色加木地板, 冷灰的界面围着它会显脏。
        // 500 及更深的才够正文对比度, 400 以下只给边线和停用态。
        slate: {
          50: '#f9f9f7', 100: '#f2f2ef', 200: '#e5e4e0', 300: '#d0cfca', 400: '#9a9994', 500: '#6b6a66',
          600: '#52514e', 700: '#3d3c3a', 800: '#292827', 900: '#1b1a19', 950: '#0e0e0d',
        },
      },
    },
  },
  plugins: [],
}
