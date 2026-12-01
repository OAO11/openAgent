//! 解密密钥来源抽象。真实实现访问系统密钥设施（会触发系统授权弹窗，
//! 由用户主动点击导入触发，属预期）；测试注入假实现。

pub trait KeyProvider: Send + Sync {
    /// Windows：DPAPI 解封（CryptUnprotectData，当前用户范围）。
    fn dpapi_unprotect(&self, blob: &[u8]) -> Result<Vec<u8>, String>;
}

/// 访问当前平台真实密钥设施的实现。
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemKeyProvider;

impl KeyProvider for SystemKeyProvider {
    fn dpapi_unprotect(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
        platform::dpapi_unprotect(blob)
    }
}

/// 导入命令使用的密钥来源：默认访问系统密钥设施。
pub fn import_key_provider() -> std::sync::Arc<dyn KeyProvider> {
    std::sync::Arc::new(SystemKeyProvider)
}

mod platform {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    pub(super) fn dpapi_unprotect(blob: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(blob.len()).map_err(|_| "DPAPI 输入过大".to_string())?,
            pbData: blob.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        // SAFETY: input 指向调用期间有效的只读缓冲；output 由系统以 LocalAlloc
        // 分配，拷出后用 LocalFree 释放。
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return Err(format!(
                "DPAPI 解密失败：{}",
                std::io::Error::last_os_error()
            ));
        }
        // SAFETY: 成功时 pbData/cbData 描述一块有效的系统分配内存。
        let data =
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            LocalFree(output.pbData as _);
        }
        Ok(data)
    }
}
