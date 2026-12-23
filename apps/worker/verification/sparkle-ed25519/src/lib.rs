#![no_std]

use core::ptr::{addr_of_mut};
use curve25519_dalek::edwards::CompressedEdwardsY;
use ed25519_dalek::{Signature, StreamVerifier, VerifyingKey};

// Each WebAssembly instance owns its scratch space and verifier. The host must
// serialize calls and only write to the returned scratch range between calls.
static mut INPUT: [u8; 65536] = [0; 65536];
static mut VERIFIER: Option<StreamVerifier> = None;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

#[no_mangle]
pub extern "C" fn input_ptr() -> *mut u8 {
    addr_of_mut!(INPUT).cast::<u8>()
}

#[no_mangle]
pub extern "C" fn init() -> i32 {
    unsafe {
        // Reset even when the new key or signature is invalid.
        *addr_of_mut!(VERIFIER) = None;
        let input = core::slice::from_raw_parts(input_ptr(), 96);
        let mut key = [0u8; 32];
        let mut sig = [0u8; 64];
        key.copy_from_slice(&input[..32]);
        sig.copy_from_slice(&input[32..96]);
        // Match dalek's verify_strict checks for small order points. The
        // stream API checks scalar canonicality and the final encoded R.
        let Some(r) = CompressedEdwardsY(sig[..32].try_into().unwrap()).decompress() else {
            return 0;
        };
        if r.is_small_order() {
            return 0;
        }
        let Ok(key) = VerifyingKey::from_bytes(&key) else { return 0; };
        if key.is_weak() {
            return 0;
        }
        let Ok(verifier) = key.verify_stream(&Signature::from_bytes(&sig)) else { return 0; };
        *addr_of_mut!(VERIFIER) = Some(verifier);
        1
    }
}

#[no_mangle]
pub extern "C" fn update(len: u32) -> i32 {
    if len > 65536 {
        unsafe { *addr_of_mut!(VERIFIER) = None; }
        return 0;
    }
    unsafe {
        let state = &mut *addr_of_mut!(VERIFIER);
        let Some(verifier) = state.as_mut() else { return 0; };
        verifier.update(core::slice::from_raw_parts(input_ptr(), len as usize));
        1
    }
}

#[no_mangle]
pub extern "C" fn finish() -> i32 {
    unsafe {
        match core::ptr::replace(addr_of_mut!(VERIFIER), None) {
            Some(verifier) => i32::from(verifier.finalize_and_verify().is_ok()),
            _ => 0,
        }
    }
}
