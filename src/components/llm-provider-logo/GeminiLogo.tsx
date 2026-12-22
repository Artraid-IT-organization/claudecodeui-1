type GeminiLogoProps = {
  className?: string;
};

const GeminiLogo = ({ className = 'w-5 h-5' }: GeminiLogoProps) => (
  <svg
    viewBox="0 0 24 24"
    role="img"
    aria-label="Gemini"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <path
      d="M12 1.68c.62 5.3 5.02 9.7 10.32 10.32-5.3.62-9.7 5.02-10.32 10.32C11.38 17.02 6.98 12.62 1.68 12 6.98 11.38 11.38 6.98 12 1.68z"
      fill="currentColor"
    />
  </svg>
);

export default GeminiLogo;
