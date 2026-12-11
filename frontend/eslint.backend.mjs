// 后端（CommonJS）lint —— 目标是「找死代码和笔误」，不做任何风格约束。
//
// 为什么这个文件放在 frontend/ 下：
//   eslint 9 只 lint cwd 之内的文件，所以必须在**仓库根目录**执行；
//   而配置里的 import 按配置文件位置解析，依赖只装在 frontend/node_modules。
//   两者兼顾：配置放 frontend/，执行时 cwd 用仓库根：
//
//   frontend/node_modules/.bin/eslint -c frontend/eslint.backend.mjs \
//     "*.js" "lib/**/*.js" "scripts/**/*.js" "test/**/*.js"
import js from '@eslint/js'
import globals from 'globals'

export default [
  {
    ignores: [
      'frontend/**',
      'node_modules/**',
      'dist-release/**',
      'logs/**',
      'db/**',
      'data/**',
      'downloads/**'
    ]
  },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.es2023 }
    },
    rules: {
      // 死代码：先按 warning 报（当前 80 处待清），清完再升级为 error
      'no-unused-vars': [
        'warn',
        {
          args: 'after-used',
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none'
        }
      ],
      // 以下一律 error：这些基本等于真 bug
      'no-undef': 'error',
      'no-redeclare': 'error',
      'no-unreachable': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-dupe-else-if': 'error',
      'no-func-assign': 'error',
      'no-cond-assign': 'error',
      // 关掉会误报或纯风格类的
      'no-empty': 'off',
      'no-constant-condition': 'off',
      'no-prototype-builtins': 'off',
      'no-useless-escape': 'off',
      'no-control-regex': 'off',
      'no-misleading-character-class': 'off',
      'no-irregular-whitespace': 'off'
    }
  },
  {
    // 这三个文件里有跑在浏览器上下文（page.evaluate / canvas 出图）的代码，
    // 里面出现 document / window / location 是正常的
    files: ['lib/douyin-qrlogin.js', 'report-image.js', 'thanks-rank.js'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser }
    }
  }
]
