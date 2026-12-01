<!-- 登录页面 -->
<template>
  <div class="flex w-full h-screen">
    <LoginLeftView />

    <div class="relative flex-1">
      <AuthTopBar />

      <div class="auth-right-wrap">
        <div class="form">
          <h3 class="title">{{ $t('login.title') }}</h3>
          <p class="sub-title">{{ $t('login.subTitle') }}</p>
          <ElForm
            ref="formRef"
            :model="formData"
            :rules="rules"
            :key="formKey"
            @keyup.enter="handleSubmit"
            style="margin-top: 25px"
          >
            <ElFormItem prop="username">
              <ElInput
                class="custom-height"
                :placeholder="$t('login.placeholder.username')"
                v-model.trim="formData.username"
                autocomplete="username"
              />
            </ElFormItem>
            <ElFormItem prop="password">
              <ElInput
                class="custom-height"
                :placeholder="$t('login.placeholder.password')"
                v-model.trim="formData.password"
                type="password"
                autocomplete="off"
                show-password
              />
            </ElFormItem>

            <!-- 推拽验证 -->
            <div class="relative pb-5 mt-6">
              <div
                class="relative z-[2] overflow-hidden select-none rounded-lg border border-transparent tad-300"
                :class="{ '!border-[#FF4E4F]': !isPassing && isClickPass }"
              >
                <ArtDragVerify
                  ref="dragVerify"
                  v-model:value="isPassing"
                  :text="$t('login.sliderText')"
                  textColor="var(--art-gray-700)"
                  :successText="$t('login.sliderSuccessText')"
                  progressBarBg="var(--main-color)"
                  :background="isDark ? '#26272F' : '#F1F1F4'"
                  handlerBg="var(--default-box-color)"
                />
              </div>
              <p
                class="absolute top-0 z-[1] px-px mt-2 text-xs text-[#f56c6c] tad-300"
                :class="{ 'translate-y-10': !isPassing && isClickPass }"
              >
                {{ $t('login.placeholder.slider') }}
              </p>
            </div>

            <div style="margin-top: 30px">
              <ElButton
                class="w-full custom-height"
                type="primary"
                @click="handleSubmit"
                :loading="loading"
                v-ripple
              >
                {{ $t('login.btnText') }}
              </ElButton>
            </div>

            <!--
              登录页上**不出现任何运维/账号信息**（用户明确要求）。
              这里原来有三块内容，全部删除：
                1. 「已带出上次登录的用户名：admin」—— 直接暴露默认管理员账号名
                2. 「忘记密码？」展开面板 —— 里面有服务端脚本路径
                   （node scripts/reset-dashboard-password.js 新密码）
                3. 「登录令牌只在本次运行期间有效…」—— 内部令牌策略
              登录页是未登录就能打开的页面，这些都属于把内部信息给外人看。
              重置密码的方法写在 README（运维看文档，不是看登录页）。
            -->
          </ElForm>

          <!-- 构建戳：排查"改了没生效"时先看这里（默认只在开发/带 ?debug=1 时显示） -->
          <p v-if="showBuildStamp" class="buildStamp">{{ buildStamp }}</p>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
  import AppConfig from '@/config'
  import { useUserStore } from '@/store/modules/user'
  import { useI18n } from 'vue-i18n'
  import { fetchLogin } from '@/api/auth-douyin'
  import { ElMessage, ElNotification, type FormInstance, type FormRules } from 'element-plus'
  import { useSettingStore } from '@/store/modules/setting'

  defineOptions({ name: 'Login' })

  const settingStore = useSettingStore()
  const { isDark } = storeToRefs(settingStore)
  const { t, locale } = useI18n()
  const formKey = ref(0)

  /*
   * 版本 + 构建时间（vite define 注入，见 vite.config.ts）。
   * 正式版默认**不显示**（这是排查用的信息，不该给终端用户看）；
   * 需要时地址栏加 ?debug=1，或在控制台输入 __BUILD__。
   */
  const showBuildStamp = import.meta.env.DEV || String(window.location.search).includes('debug=1')
  const buildStamp = `v${__APP_VERSION__} · 构建 ${__APP_BUILD__}`

  // 监听语言切换，重置表单
  watch(locale, () => {
    formKey.value++
  })

  const dragVerify = ref()

  const userStore = useUserStore()
  const router = useRouter()
  const route = useRoute()
  const isPassing = ref(false)
  const isClickPass = ref(false)

  const formRef = ref<FormInstance>()

  /**
   * 登录表单。
   *
   * 原来这里有个「管理员 / 游客」下拉，把 admin/123456 直接预填进表单 ——
   * 等于把默认口令写在页面上，谁点一下都能进。已去掉，改成手输用户名密码。
   */
  const formData = reactive({
    username: '',
    password: ''
  })

  /** 上一次登录的用户名不做任何本地保存：登录页是未登录页面，
   *  预填账号名等于把账号信息摆在页面上（用户要求登录页不出现这些）。 */

  const rules = computed<FormRules>(() => ({
    username: [{ required: true, message: t('login.placeholder.username'), trigger: 'blur' }],
    password: [{ required: true, message: t('login.placeholder.password'), trigger: 'blur' }]
  }))

  const loading = ref(false)
  onMounted(() => {
    // 清除残留的旧登录态（仅清状态，不跳转，避免守卫循环）
    if (userStore.isLogin) {
      userStore.setLoginStatus(false)
      userStore.setToken('')
      userStore.setUserInfo({} as any)
    }
    // 不再带出上次登录的用户名：那会在登录页上显示账号名（用户要求）
  })

  // 登录
  const handleSubmit = async () => {
    if (!formRef.value) return

    try {
      // 表单验证
      const valid = await formRef.value.validate()
      if (!valid) return

      // 拖拽验证
      if (!isPassing.value) {
        isClickPass.value = true
        return
      }

      loading.value = true

      // 真实登录接口（401 由拦截器统一处理）
      const { token, refreshToken, roles, userId, userName, avatar } = await fetchLogin({
        userName: formData.username,
        password: formData.password
      })

      // 存储 token 和登录状态
      userStore.setToken(token, refreshToken)
      userStore.setUserInfo({ userId, userName, roles, avatar: avatar || '' } as any)
      userStore.setLoginStatus(true)

      // 登录成功处理（带上账号名，提示里显示"欢迎回来，admin"）
      showLoginSuccessNotice(userName)

      // 获取 redirect 参数，如果存在则跳转到指定页面，否则跳转到首页
      // （只认站内、且不指向登录页本身的目标，避免 redirect 套娃把自己转回来）
      const raw = String(route.query.redirect || '')
      const redirect = raw && !raw.startsWith('/auth/login') ? raw : '/'
      router.push(redirect)
    } catch (error) {
      /*
       * 原来这里把错误吞掉了（只在 HttpError 分支写了句注释），
       * 密码输错时页面毫无反应，用户不知道是错在哪。
       * 现在把后端给的真实原因显出来。
       */
      const beMsg = (error as { backendMessage?: string })?.backendMessage
      const status = (error as { response?: { status?: number } })?.response?.status
      /*
       * 后端 401 是带成品文案的（sendError → { error: '用户名或密码错误' }），
       * 会挂在 error.backendMessage 上。原来两个分支都写成 `!beMsg` 才提示 ——
       * 于是「后端给了原因」反而一个字都不显示，登录不存在账号时页面毫无反应。
       * 现在：有后端文案就直接显示，没有才用兜底文案。
       */
      if (beMsg) {
        ElMessage.error(beMsg)
      } else if (status === 401) {
        ElMessage.error('用户名或密码错误')
      } else {
        ElMessage.error((error as Error)?.message || '登录失败，请稍后重试')
      }
      // 失败时把滑块复位，避免"验证通过"的假象
      isPassing.value = false
      resetDragVerify()
    } finally {
      loading.value = false
      if (isPassing.value) resetDragVerify()
    }
  }

  // 重置拖拽验证
  const resetDragVerify = () => {
    dragVerify.value.reset()
  }

  /**
   * 登录成功提示。
   *
   * 原来正文是「${欢迎回来}, ${系统名}!」—— 用户反馈"欢迎回来后边应该是账号名字"。
   * 账号名取登录接口返回的 userName（与 userStore 里存的是同一个值）。
   */
  const showLoginSuccessNotice = (accountName: string) => {
    setTimeout(() => {
      ElNotification({
        title: t('login.success.title'),
        type: 'success',
        duration: 2500,
        zIndex: 10000,
        message: `${t('login.success.message')}，${accountName || formData.username}！`
      })
    }, 1000)
  }
</script>

<style scoped>
  @import './style.css';

  /* 登录页底部构建戳：小字灰字，不抢视觉 */
  .buildStamp {
    margin: 18px 0 0;
    text-align: center;
    font-size: 11px;
    color: var(--art-gray-400, #9aa0a6);
    user-select: text;
  }
</style>

<style lang="scss" scoped>
  :deep(.el-select__wrapper) {
    height: 40px !important;
  }

  /* 「忘记密码？」与展开的重置说明已从登录页移除（未登录页面不暴露运维信息），
     对应的 .dy-link-reset / .dy-reset-help 样式一并删除。 */
</style>
