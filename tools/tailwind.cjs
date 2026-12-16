module.exports = {
    darkMode: 'class',
    content: ['./app/src/main/assets/vision/*.{html,js}'],
    theme: {
        extend: {
            fontFamily: { sans: ['Inter', 'system-ui', 'sans-serif'], mono: ['JetBrains Mono', 'monospace'] },
            borderRadius: { squircle: '24px', 'squircle-lg': '30px' }
        }
    }
};
